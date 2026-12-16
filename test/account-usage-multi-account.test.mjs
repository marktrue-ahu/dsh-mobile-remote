// GitLab #230 / GitHub #113：用量查看适配多账号（服务端契约回归）。
//
// 覆盖：
// - Codex 多账号占位 + 活动账号额度、活动失败保留来源、旧插件无 accounts() 降级；
// - OpenCode Go 多账号（活动识别、逐账号额度、失败隔离、缺凭据、活动失败保留来源、
//   并发有界、legacy 单凭据回退、来源级失败）；
// - 失败码 allow-list 与响应无敏感字段（token/key/凭据 ref/完整邮箱/原始异常/路径）；
// - DeepSeek 单凭据来源保持现状；
// - 每个含 accounts[] 的来源有且仅有一个 active；
// - 缓存 60s / refresh=1 / 2s 防连点 / 账号失败仍缓存 / 来源级失败不缓存 / in-flight 共享。
//
// 全部使用 fake 插件模块 / 设置 / 凭据 / fetch，不访问真实宿主或网络。

import test from "node:test";
import assert from "node:assert/strict";
import {
	ACCOUNT_FAILURE,
	codexAccountFailureCode,
	openCodeAccountFailureCode,
	parseOpenCodeAccounts,
	sanitizeMaskedEmail,
} from "../lib/account-usage.js";
import {
	queryAccountUsage,
	queryCodexUsage,
	queryDeepSeekUsage,
	queryOpenCodeUsage,
} from "../lib/index.js";
import { createAccountUsageCache } from "../lib/account-usage-cache.js";

const SECRET_A = "sk-synthetic-secret-A\nvalue";
const SECRET_B = "sk-synthetic-secret-B";
const SECRET_C = "sk-synthetic-secret-C";

function makeCtx({ settings, credentials } = {}) {
	const services = new Map();
	if (settings !== undefined) services.set("settings", settings);
	if (credentials !== undefined) services.set("credentials", credentials);
	return { get: (name) => services.get(name) };
}

function modernSettings(rows = []) {
	return { describe: () => rows };
}

function settingsWithRows(rows) {
	return modernSettings(rows.map(([ns, value]) => ({ ns, value })));
}

function credentialsFor(map) {
	return {
		async resolve(ref) {
			return map.has(ref) ? { value: map.get(ref) } : undefined;
		},
		async readRecord() {
			return undefined;
		},
	};
}

function jsonResponse(body, { ok = true, status = 200 } = {}) {
	return {
		ok,
		status,
		body: { cancel: async () => {} },
		async json() {
			return body;
		},
	};
}

function openCodeUsage(rolling, weekly, monthly) {
	return {
		usage: {
			rolling: { status: "ok", percent: rolling, resetsAt: "2030-01-01T00:00:00Z" },
			weekly: { status: "ok", percent: weekly },
			monthly: { status: "ok", percent: monthly },
		},
	};
}

function assertSingleActive(source) {
	if (!Array.isArray(source?.accounts)) return;
	const active = source.accounts.filter((account) => account.active === true);
	assert.equal(active.length, 1, `${source.id} 有且仅有一个 active`);
	for (const account of source.accounts) {
		assert.equal(typeof account.id, "string");
		assert.ok(account.id.length > 0);
		assert.equal(typeof account.label, "string");
		assert.ok(account.label.trim().length > 0);
		if (account.failure !== undefined) {
			assert.equal(account.available, false);
			assert.ok(Object.values(ACCOUNT_FAILURE).includes(account.failure), `未知失败码 ${account.failure}`);
			assert.equal(account.windows, undefined, "失败账号不带配额字段");
		}
	}
}

// ───────────────────── 纯函数与解析 ─────────────────────

test("#230 失败码映射：超时/重新登录/未知错误只落 allow-list", () => {
	assert.equal(codexAccountFailureCode({ code: "OPENAI_CODEX_REAUTH_REQUIRED" }), "needs-relogin");
	assert.equal(codexAccountFailureCode({ name: "TimeoutError" }), "timeout");
	assert.equal(codexAccountFailureCode({ name: "AbortError" }), "timeout");
	assert.equal(codexAccountFailureCode({ code: "ETIMEDOUT" }), "timeout");
	assert.equal(codexAccountFailureCode({ status: 500, message: "secret" }), "provider-unavailable");
	assert.equal(openCodeAccountFailureCode({ name: "TimeoutError" }), "timeout");
	assert.equal(openCodeAccountFailureCode({ code: "ECONNRESET" }), "provider-unavailable");
	assert.equal(openCodeAccountFailureCode(undefined), "provider-unavailable");
});

test("#230 sanitizeMaskedEmail：保留已脱敏投影，兜底遮罩完整邮箱，拒绝无掩码邮箱", () => {
	assert.equal(sanitizeMaskedEmail("p***@example.com"), "p***@example.com");
	assert.equal(sanitizeMaskedEmail("p••@example.com"), "p••@example.com");
	assert.equal(sanitizeMaskedEmail("user@example.com"), "us••@example.com");
	assert.equal(sanitizeMaskedEmail("••••"), "••••");
	assert.equal(sanitizeMaskedEmail("not-an-email"), undefined);
	assert.equal(sanitizeMaskedEmail(""), undefined);
	assert.equal(sanitizeMaskedEmail("a\nb@example.com"), "ab••@example.com");
});

test("#230 parseOpenCodeAccounts：缺失/空退化单凭据；非法配置返回 error", () => {
	assert.deepEqual(parseOpenCodeAccounts(undefined), { multi: false });
	assert.deepEqual(parseOpenCodeAccounts(null), { multi: false });
	assert.deepEqual(parseOpenCodeAccounts({ apiKeyEnv: "OPENCODE_API_KEY" }), { multi: false });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: null }), { multi: false });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: [] }), { multi: false });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: "bad" }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts("bad"), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ apiKeyEnv: "bad-ref", accounts: [{ id: "a", name: "A", apiKeyEnv: "X_KEY" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: [{ id: "a", name: "A", apiKeyEnv: "DEEPSEEK_API_KEY" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({
		accounts: [
			{ id: "a", name: "A", apiKeyEnv: "X_KEY" },
			{ id: "a", name: "B", apiKeyEnv: "Y_KEY" },
		],
	}), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({
		accounts: [
			{ id: "a", name: "A", apiKeyEnv: "X_KEY" },
			{ id: "b", name: "B", apiKeyEnv: "X_KEY" },
		],
	}), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({
		accounts: [{ id: "X_KEY", name: "A", apiKeyEnv: "X_KEY" }],
	}), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({
		accounts: [{ id: "legacy:OPENCODE_API_KEY", name: "A", apiKeyEnv: "X_KEY" }],
	}), { error: true });
	const parsed = parseOpenCodeAccounts({
		apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_B",
		accounts: [
			{ id: "acc-a", name: "work-main", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_A" },
			{ id: "acc-b", name: "  ", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_B" },
		],
	});
	assert.equal(parsed.multi, true);
	assert.equal(parsed.activeRef, "DSH_OPENCODE_GO_ACCOUNT_B");
	assert.deepEqual(parsed.accounts.map((a) => a.id), ["acc-a", "acc-b"]);
	assert.deepEqual(parsed.accounts.map((a) => a.label), ["work-main", "Account 2"]);
});

// ───────────────────── Codex 多账号适配层 ─────────────────────

function fakeCodexModule({
	accounts,
	usage,
	readError,
	authenticated = true,
	activations = [],
} = {}) {
	return {
		OpenAICodexCredentialStore: class {
			async captureActiveAccount() {
				return {
					...(accounts === undefined ? {} : {
						accounts: async () => (typeof accounts === "function" ? accounts() : accounts),
					}),
				};
			}
			async activate(key) {
				activations.push(key);
			}
		},
		async openAICodexAuthStatus() {
			return { authenticated };
		},
		async readOpenAICodexRateLimits() {
			if (readError) throw readError;
			return usage ?? {
				rateLimits: [
					{ id: "codex", windows: [{ windowSeconds: 18_000, remainingPercent: 72, resetAt: 1_800_000_000 }] },
				],
				credits: { unlimited: false, balance: "8.00" },
				individualLimit: { limit: "100", used: "28", remaining: "72", remainingPercent: 72 },
			};
		},
	};
}

const CODEX_SUMMARIES = [
	{ accountKey: "acct_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", displayName: "Personal", maskedEmail: "p***@example.com", active: true },
	{ accountKey: "acct_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", displayName: "Work", maskedEmail: "w***@example.com", active: false },
	{ accountKey: "acct_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC", displayName: "Studio", active: false },
];

test("#230 Codex：多账号列出全部账号，仅活动账号有额度，其余为 unsupported-multi-account 占位", async () => {
	const activations = [];
	const mod = fakeCodexModule({ accounts: CODEX_SUMMARIES, activations });
	const ctx = makeCtx({ settings: modernSettings() });
	const result = await queryCodexUsage(ctx, { loadCodexConnect: async () => mod });
	assert.equal(result.configured, true);
	assert.equal(result.failed, undefined);
	const source = result.source;
	assert.equal(source.id, "codex");
	assert.equal(source.title, "Codex");
	assert.equal(source.accounts.length, 3);
	assertSingleActive(source);
	assert.deepEqual(source.accounts.map((a) => a.id), CODEX_SUMMARIES.map((s) => s.accountKey));
	assert.deepEqual(source.accounts.map((a) => a.label), ["Personal", "Work", "Studio"]);
	assert.deepEqual(source.accounts.map((a) => a.active), [true, false, false]);
	assert.equal(source.accounts[0].maskedEmail, "p***@example.com");
	assert.equal(source.accounts[0].available, true);
	assert.equal(source.accounts[0].windows.length, 1);
	assert.equal(source.accounts[0].windows[0].remainingPercent, 72);
	assert.equal(source.accounts[0].credits.balance, "8.00");
	assert.equal(source.accounts[0].failure, undefined);
	assert.equal(source.accounts[1].available, false);
	assert.equal(source.accounts[1].failure, "unsupported-multi-account");
	assert.equal(source.accounts[2].available, false);
	assert.equal(source.accounts[2].failure, "unsupported-multi-account");
	assert.equal(source.windows.length, 1);
	assert.deepEqual(source.account, { displayName: "Personal", maskedEmail: "p***@example.com" });
	assert.equal(activations.length, 0, "不得调用 activate 改变宿主活动账号");
	assert.equal(JSON.stringify(result).includes("acct_AAAA"), true, "id 使用插件 accountKey");
});

test("#230 Codex：活动账号失败保留来源与账号列表（reauth/timeout/其它），不计来源级失败", async () => {
	const cases = [
		{ error: Object.assign(new Error(`reauth ${SECRET_A}`), { code: "OPENAI_CODEX_REAUTH_REQUIRED" }), code: "needs-relogin" },
		{ error: Object.assign(new Error(`timed out ${SECRET_B}`), { name: "TimeoutError" }), code: "timeout" },
		{ error: Object.assign(new Error(`HTTP 503 with ${SECRET_C}`), { status: 503 }), code: "provider-unavailable" },
	];
	for (const { error, code } of cases) {
		const mod = fakeCodexModule({ accounts: CODEX_SUMMARIES, readError: error });
		const ctx = makeCtx({ settings: modernSettings() });
		const result = await queryCodexUsage(ctx, { loadCodexConnect: async () => mod });
		assert.equal(result.configured, true, code);
		assert.equal(result.failed, undefined, `${code} 不得计入来源级失败`);
		const source = result.source;
		assertSingleActive(source);
		assert.equal(source.accounts.length, 3);
		assert.equal(source.accounts[0].active, true);
		const active = source.accounts[0];
		assert.equal(active.available, false);
		assert.equal(active.failure, code);
		assert.equal(active.windows, undefined);
		for (const other of source.accounts.slice(1)) {
			assert.equal(other.available, false);
			assert.equal(other.failure, "unsupported-multi-account");
		}
		assert.equal(source.windows, undefined, "活动失败时 top-level 配额字段省略");
		assert.deepEqual(source.account, { displayName: "Personal", maskedEmail: "p***@example.com" });
		const text = JSON.stringify(result);
		assert.equal(text.includes("sk-synthetic-secret"), false);
		assert.equal(text.includes("HTTP 503"), false);
		assert.equal(text.includes("reauth"), false);
		assert.equal(text.includes("timed out"), false);
	}
});

test("#230 Codex：单账号仍返回 accounts[]（UI 隐藏选择器）", async () => {
	const mod = fakeCodexModule({ accounts: [CODEX_SUMMARIES[0]] });
	const ctx = makeCtx({ settings: modernSettings() });
	const result = await queryCodexUsage(ctx, { loadCodexConnect: async () => mod });
	assert.equal(result.source.accounts.length, 1);
	assertSingleActive(result.source);
	assert.equal(result.source.accounts[0].active, true);
	assert.equal(result.source.accounts[0].available, true);
	assert.equal(result.source.windows.length, 1);
});

test("#230 Codex：旧插件无 accounts() 退化为现有来源级语义（不虚构 accounts）", async () => {
	const okMod = fakeCodexModule({ accounts: undefined });
	const ctx = makeCtx({ settings: modernSettings() });
	const ok = await queryCodexUsage(ctx, { loadCodexConnect: async () => okMod });
	assert.equal(ok.configured, true);
	assert.equal(ok.source.id, "codex");
	assert.equal(ok.source.accounts, undefined, "旧插件不得虚构 accounts[]");
	assert.equal(ok.source.windows.length, 1);

	const failMod = fakeCodexModule({
		accounts: undefined,
		readError: Object.assign(new Error(`secret ${SECRET_A}`), { name: "TimeoutError" }),
	});
	const failed = await queryCodexUsage(ctx, { loadCodexConnect: async () => failMod });
	assert.equal(failed.configured, true);
	assert.equal(failed.failed, true);
	assert.equal(failed.failedId, "codex");
	assert.equal(failed.source, undefined, "旧插件失败保持来源级隐藏");
	assert.match(failed.failedReason, /^[a-z-]+（.+）$/);
	assert.equal(JSON.stringify(failed).includes("secret"), false);
});

test("#230 Codex：accounts() 为空 / 未登录 / 插件缺失均不返回来源", async () => {
	const ctx = makeCtx({ settings: modernSettings() });
	const empty = await queryCodexUsage(ctx, { loadCodexConnect: async () => fakeCodexModule({ accounts: [] }) });
	assert.equal(empty.configured, true);
	assert.equal(empty.source.id, "codex");
	assert.equal(empty.source.accounts, undefined);

	const signedOut = await queryCodexUsage(ctx, { loadCodexConnect: async () => fakeCodexModule({ accounts: CODEX_SUMMARIES, authenticated: false }) });
	// fakeCodexModule 的 authStatus 恒为 authenticated 参数；未登录必须 configured:false。
	assert.equal(signedOut.configured, false);

	const missing = await queryCodexUsage(ctx, { loadCodexConnect: async () => { throw new Error("not installed"); } });
	assert.equal(missing.configured, false);
	const missingExports = await queryCodexUsage(ctx, { loadCodexConnect: async () => ({}) });
	assert.equal(missingExports.configured, false);
});

test("#230 Codex：active 缺失/重复时仍保证唯一 active；完整邮箱不泄露", async () => {
	const summaries = [
		{ accountKey: "acct_one", displayName: "A", maskedEmail: "alice@example.com", active: false },
		{ accountKey: "acct_two", displayName: "", active: true },
		{ accountKey: "acct_three", displayName: "C", active: true },
	];
	const mod = fakeCodexModule({ accounts: summaries });
	const ctx = makeCtx({ settings: modernSettings() });
	const result = await queryCodexUsage(ctx, { loadCodexConnect: async () => mod });
	const source = result.source;
	assertSingleActive(source);
	assert.equal(source.accounts[0].maskedEmail, "al••@example.com");
	assert.equal(JSON.stringify(result).includes("alice@example.com"), false, "完整邮箱不得泄露");
	assert.equal(source.accounts[1].label, "Account 2");
	assert.deepEqual(source.accounts.map((a) => a.active), [false, true, false]);

	const noneActive = [
		{ accountKey: "acct_one", displayName: "A", active: false },
		{ accountKey: "acct_two", displayName: "B", active: false },
	];
	const result2 = await queryCodexUsage(ctx, { loadCodexConnect: async () => fakeCodexModule({ accounts: noneActive }) });
	assertSingleActive(result2.source);
	assert.equal(result2.source.accounts[0].active, true);
	assert.equal(result2.source.accounts[0].available, true);
});

test("#230 Codex：来源级失败仍支持 proxy 语义与旧插件错误脱敏", async () => {
	const settings = settingsWithRows([["llm-openai-codex", { enableProxy: true, proxyUrl: "http://127.0.0.1:7890" }]]);
	const oldMod = { ...fakeCodexModule({ accounts: undefined }), OpenAICodexCredentialStore: class { async captureActiveAccount() { return {}; } } };
	const ctx = makeCtx({ settings });
	const result = await queryCodexUsage(ctx, { loadCodexConnect: async () => oldMod });
	assert.equal(result.configured, true);
	assert.equal(result.failed, true);
	assert.equal(result.failedId, "codex");
	assert.match(result.failedReason, /宿主未提供代理管理器/);
});

// ───────────────────── OpenCode Go 多账号 ─────────────────────

const GO_REFS = {
	a: "DSH_OPENCODE_GO_ACCOUNT_TEST_A",
	b: "DSH_OPENCODE_GO_ACCOUNT_TEST_B",
	c: "DSH_OPENCODE_GO_ACCOUNT_TEST_C",
};

function goSettings(accounts, activeRef = GO_REFS.b) {
	return settingsWithRows([[
		"llm-opencode-go",
		{
			apiKeyEnv: activeRef,
			accounts: accounts ?? [
				{ id: "acc-a", name: "work-main", apiKeyEnv: GO_REFS.a, plan: "go" },
				{ id: "acc-b", name: "personal-lab", apiKeyEnv: GO_REFS.b, plan: "go" },
				{ id: "acc-c", name: "team-shared", apiKeyEnv: GO_REFS.c, plan: "go" },
			],
		},
	]]);
}

function goCredentials({ b = SECRET_B } = {}) {
	return credentialsFor(new Map([
		[GO_REFS.a, SECRET_A],
		[GO_REFS.b, b],
		[GO_REFS.c, SECRET_C],
	]));
}

test("#230 OpenCode Go：多账号逐账号额度、活动识别、失败隔离、无敏感字段泄露", async () => {
	const seenAuth = [];
	const fetchImpl = async (url, init) => {
		assert.equal(url, "https://opencode.ai/zen/go/v1/usage", "只允许固定官方 usage URL");
		const auth = init.headers.authorization;
		seenAuth.push(auth);
		if (auth === `Bearer ${SECRET_A}`) return jsonResponse(openCodeUsage(12, 40, 50));
		if (auth === `Bearer ${SECRET_B}`) return jsonResponse(openCodeUsage(62, 38, 12));
		if (auth === `Bearer ${SECRET_C}`) return jsonResponse({ error: "upstream down" }, { ok: false, status: 503 });
		throw new Error("unexpected credential");
	};
	const ctx = makeCtx({ settings: goSettings(), credentials: goCredentials() });
	const result = await queryOpenCodeUsage(ctx, { fetch: fetchImpl, timeoutMs: 1000 });
	assert.equal(result.configured, true);
	assert.equal(result.failed, undefined);
	const source = result.source;
	assert.equal(source.id, "opencode-go");
	assert.equal(source.title, "OpenCode Go");
	assert.equal(source.kind, "quota");
	assert.equal(source.accounts.length, 3);
	assertSingleActive(source);
	// 与插件 accountsOf 一致：活动账号在前，其余保持设置顺序。
	assert.deepEqual(source.accounts.map((a) => a.id), ["acc-b", "acc-a", "acc-c"]);
	assert.deepEqual(source.accounts.map((a) => a.label), ["personal-lab", "work-main", "team-shared"]);
	assert.deepEqual(source.accounts.map((a) => a.active), [true, false, false]);
	assert.equal(source.accounts[0].available, true);
	assert.equal(source.accounts[0].windows[0].remainingPercent, 38);
	assert.equal(source.accounts[1].available, true);
	assert.equal(source.accounts[1].windows[0].remainingPercent, 88);
	assert.equal(source.accounts[2].available, false);
	assert.equal(source.accounts[2].failure, "provider-unavailable");
	assert.equal(source.accounts[2].windows, undefined);
	assert.deepEqual(source.windows.map((w) => w.remainingPercent), [38, 62, 88], "top-level 为活动账号窗口");
	assert.equal(seenAuth.length, 3);
	const text = JSON.stringify(result);
	for (const secret of [SECRET_A, SECRET_B, SECRET_C, GO_REFS.a, GO_REFS.b, GO_REFS.c, "DSH_OPENCODE_GO_ACCOUNT_"]) {
		assert.equal(text.includes(secret), false, `响应不得包含 ${secret}`);
	}
	assert.equal(text.includes("upstream down"), false, "不返回上游错误原文");
});

test("#230 OpenCode Go：缺凭据账号隔离为 missing-credential，其余账号不受影响", async () => {
	const credentials = credentialsFor(new Map([
		[GO_REFS.a, SECRET_A],
		[GO_REFS.c, SECRET_C],
	]));
	const fetched = [];
	const fetchImpl = async (_url, init) => {
		fetched.push(init.headers.authorization);
		if (init.headers.authorization === `Bearer ${SECRET_A}`) return jsonResponse(openCodeUsage(20, 20, 20));
		return jsonResponse(openCodeUsage(50, 50, 50));
	};
	const ctx = makeCtx({ settings: goSettings(), credentials });
	const result = await queryOpenCodeUsage(ctx, { fetch: fetchImpl });
	const source = result.source;
	assertSingleActive(source);
	// 活动账号 B 排首位，其余保持设置顺序（A、C）。
	assert.equal(source.accounts[0].id, "acc-b");
	assert.equal(source.accounts[0].active, true, "活动账号为 settings.apiKeyEnv 对应账号且排在首位");
	assert.equal(source.accounts[0].available, false);
	assert.equal(source.accounts[0].failure, "missing-credential");
	assert.equal(source.accounts[1].id, "acc-a");
	assert.equal(source.accounts[1].available, true);
	assert.equal(source.accounts[1].windows[0].remainingPercent, 80);
	assert.equal(source.accounts[2].id, "acc-c");
	assert.equal(source.accounts[2].available, true);
	assert.equal(source.accounts[2].windows[0].remainingPercent, 50);
	assert.equal(fetched.length, 2, "缺凭据账号不发起请求");
	assert.equal(source.windows, undefined, "活动账号失败时 top-level 配额字段省略");
	assert.equal(JSON.stringify(result).includes(SECRET_A), false);
});

test("#230 OpenCode Go：活动账号失败但其它可用仍保留来源，不触发 partial", async () => {
	const fetchImpl = async (_url, init) => {
		if (init.headers.authorization === `Bearer ${SECRET_B}`) {
			throw Object.assign(new Error(`boom ${SECRET_B}`), { name: "TimeoutError" });
		}
		if (init.headers.authorization === `Bearer ${SECRET_A}`) return jsonResponse(openCodeUsage(10, 10, 10));
		return jsonResponse(openCodeUsage(30, 30, 30));
	};
	const ctx = makeCtx({ settings: goSettings(), credentials: goCredentials() });
	const result = await queryOpenCodeUsage(ctx, { fetch: fetchImpl });
	const source = result.source;
	assert.equal(result.configured, true);
	assert.equal(result.failed, undefined);
	assertSingleActive(source);
	assert.equal(source.accounts[0].active, true);
	assert.equal(source.accounts[0].available, false);
	assert.equal(source.accounts[0].failure, "timeout");
	assert.equal(source.accounts[1].available, true);
	assert.equal(source.accounts[2].available, true);
	assert.equal(source.windows, undefined);
	assert.equal(JSON.stringify(result).includes("boom"), false);
});

test("#230 OpenCode Go：activeRef 无匹配时回退首个可用，否则首个，且 active 唯一", async () => {
	const fetchImpl = async (_url, init) => {
		if (init.headers.authorization === `Bearer ${SECRET_A}`) {
			return jsonResponse({ error: "nope" }, { ok: false, status: 500 });
		}
		return jsonResponse(openCodeUsage(10, 20, 30));
	};
	const ctx = makeCtx({
		settings: goSettings(undefined, "DSH_OPENCODE_GO_ACCOUNT_MISSING"),
		credentials: goCredentials(),
	});
	const result = await queryOpenCodeUsage(ctx, { fetch: fetchImpl });
	const source = result.source;
	assertSingleActive(source);
	assert.deepEqual(source.accounts.map((a) => a.id), ["acc-b", "acc-a", "acc-c"]);
	assert.deepEqual(source.accounts.map((a) => a.active), [true, false, false]);
	assert.equal(source.accounts[0].available, true);

	const allFail = async () => jsonResponse({ error: "nope" }, { ok: false, status: 500 });
	const result2 = await queryOpenCodeUsage(ctx, { fetch: allFail });
	assertSingleActive(result2.source);
	assert.deepEqual(result2.source.accounts.map((a) => a.active), [true, false, false], "全部失败回退首个账号");
	assert.equal(result2.source.windows, undefined);
});

test("#230 OpenCode Go：并发有界（≤4）且保持设置顺序", async () => {
	const accounts = Array.from({ length: 6 }, (_, index) => ({
		id: `acc-${index}`,
		name: `account-${index}`,
		apiKeyEnv: `DSH_OPENCODE_GO_ACCOUNT_CONC${index}`,
	}));
	const map = new Map(accounts.map((account, index) => [account.apiKeyEnv, `secret-conc-${index}`]));
	let active = 0;
	let maxActive = 0;
	const fetchImpl = async (_url, init) => {
		active += 1;
		maxActive = Math.max(maxActive, active);
		await new Promise((resolve) => setTimeout(resolve, 5));
		active -= 1;
		const index = Number(init.headers.authorization.split("-").pop());
		return jsonResponse(openCodeUsage(index, index, index));
	};
	const ctx = makeCtx({
		settings: goSettings(accounts, "DSH_OPENCODE_GO_ACCOUNT_CONC0"),
		credentials: credentialsFor(map),
	});
	const result = await queryOpenCodeUsage(ctx, { fetch: fetchImpl });
	assert.equal(maxActive, 4, "并发上限为 4");
	assert.deepEqual(result.source.accounts.map((a) => a.id), accounts.map((a) => a.id));
	assertSingleActive(result.source);
});

test("#230 OpenCode Go：legacy 单凭据回退（无多账号能力时行为不变）", async () => {
	const settings = settingsWithRows([[
		"llm-pi-ai",
		{ providers: { "opencode-go": { apiKeyEnv: "OPENCODE_GO_LEGACY_TEST_KEY" } } },
	]]);
	const credentials = credentialsFor(new Map([["OPENCODE_GO_LEGACY_TEST_KEY", SECRET_A]]));
	const ctx = makeCtx({ settings, credentials });
	const urls = [];
	const okFetch = async (url) => {
		urls.push(url);
		return jsonResponse(openCodeUsage(12, 40, 50));
	};
	const ok = await queryOpenCodeUsage(ctx, { fetch: okFetch });
	assert.equal(ok.configured, true);
	assert.equal(ok.source.id, "opencode-go");
	assert.equal(ok.source.accounts, undefined, "legacy 不返回 accounts[]");
	assert.deepEqual(ok.source.windows.map((w) => w.remainingPercent), [88, 60, 50]);
	assert.deepEqual(urls, ["https://opencode.ai/zen/go/v1/usage"]);

	const failFetch = async () => jsonResponse({ error: "secret body" }, { ok: false, status: 503 });
	const failed = await queryOpenCodeUsage(ctx, { fetch: failFetch });
	assert.equal(failed.configured, true);
	assert.equal(failed.failed, true);
	assert.equal(failed.failedId, "opencode-go");
	assert.equal(failed.failedReason, "HTTP 503");
	assert.equal(failed.source, undefined);

	const timeoutFetch = async () => {
		throw Object.assign(new Error(`timeout ${SECRET_A}`), { name: "TimeoutError" });
	};
	const timedOut = await queryOpenCodeUsage(ctx, { fetch: timeoutFetch });
	assert.equal(timedOut.failed, true);
	assert.match(timedOut.failedReason, /^timeout（.+）$/);
	assert.equal(JSON.stringify(timedOut).includes("sk-synthetic-secret"), false);

	const noKeyCtx = makeCtx({ settings, credentials: credentialsFor(new Map()) });
	const missing = await queryOpenCodeUsage(noKeyCtx, { fetch: okFetch });
	assert.equal(missing.configured, false);
});

test("#230 OpenCode Go：accounts 为空/缺失时退化 legacy；来源级失败计入 failedCount", async () => {
	const legacySettings = settingsWithRows([[
		"llm-pi-ai",
		{ providers: { "opencode-go": { apiKeyEnv: "OPENCODE_GO_LEGACY_TEST_KEY" } } },
	]]);
	const credentials = credentialsFor(new Map([["OPENCODE_GO_LEGACY_TEST_KEY", SECRET_A]]));
	const fetchImpl = async () => jsonResponse(openCodeUsage(10, 20, 30));
	for (const value of [
		{ apiKeyEnv: "OPENCODE_API_KEY", accounts: [] },
		{ apiKeyEnv: "OPENCODE_API_KEY" },
		{ apiKeyEnv: "OPENCODE_API_KEY", accounts: null },
	]) {
		const settings = {
			describe: () => [
				{ ns: "llm-opencode-go", value },
				{ ns: "llm-pi-ai", value: { providers: { "opencode-go": { apiKeyEnv: "OPENCODE_GO_LEGACY_TEST_KEY" } } } },
			],
		};
		const result = await queryOpenCodeUsage(makeCtx({ settings, credentials }), { fetch: fetchImpl });
		assert.equal(result.source.accounts, undefined);
		assert.equal(result.source.windows.length, 3);
	}

	// 设置读取抛错 → 来源级失败（不返回 source、不发 fetch）
	let fetchCalls = 0;
	const throwingCtx = makeCtx({
		settings: { describe: () => { throw new Error("settings boom"); } },
		credentials,
	});
	const failed = await queryOpenCodeUsage(throwingCtx, { fetch: async () => { fetchCalls += 1; return fetchImpl(); } });
	assert.equal(failed.configured, true);
	assert.equal(failed.failed, true);
	assert.equal(failed.failedId, "opencode-go");
	assert.equal(failed.source, undefined);
	assert.equal(fetchCalls, 0);
	assert.equal(JSON.stringify(failed).includes("settings boom"), false);

	// 账号配置非法（如重复 id / 非数组）→ 来源级失败
	for (const value of [
		{ accounts: [{ id: "dup", name: "A", apiKeyEnv: "K_A" }, { id: "dup", name: "B", apiKeyEnv: "K_B" }] },
		{ accounts: "bad" },
		{ accounts: [{ id: "K_A", name: "A", apiKeyEnv: "K_A" }] },
	]) {
		const ctx = makeCtx({
			settings: settingsWithRows([
				["llm-opencode-go", value],
				["llm-pi-ai", { providers: { "opencode-go": { apiKeyEnv: "OPENCODE_GO_LEGACY_TEST_KEY" } } }],
			]),
			credentials: credentialsFor(new Map([["OPENCODE_GO_LEGACY_TEST_KEY", SECRET_A]])),
		});
		const bad = await queryOpenCodeUsage(ctx, { fetch: fetchImpl });
		assert.equal(bad.configured, true);
		assert.equal(bad.failed, true);
		assert.equal(bad.failedId, "opencode-go");
		assert.equal(bad.source, undefined);
		assert.equal(JSON.stringify(bad).includes("OPENCODE_GO_LEGACY_TEST_KEY"), false);
	}
	// 来源级失败不应被当作 legacy 成功（旧设置仍被读取时也不能降级吞错）
	const mixed = await queryOpenCodeUsage(makeCtx({
		settings: settingsWithRows([
			["llm-opencode-go", { accounts: [{ id: "K_A", name: "A", apiKeyEnv: "K_A" }] }],
			["llm-pi-ai", { providers: { "opencode-go": { apiKeyEnv: "OPENCODE_GO_LEGACY_TEST_KEY" } } }],
		]),
		credentials,
	}), { fetch: fetchImpl });
	assert.equal(mixed.failed, true);
	assert.equal(mixed.source, undefined);
});

test("#230 OpenCode Go：旧宿主无 settings 服务时仍走 legacy 凭据解析", async () => {
	const ctx = {
		get: (name) => (name === "credentials" ? {
			async resolve(ref) {
				return ref === "OPENCODE_GO_API_KEY" ? { value: SECRET_A } : undefined;
			},
			async readRecord() { return undefined; },
		} : undefined),
	};
	const result = await queryOpenCodeUsage(ctx, {
		fetch: async () => jsonResponse(openCodeUsage(10, 20, 30)),
	});
	assert.equal(result.configured, true);
	assert.equal(result.source.accounts, undefined);
	assert.equal(result.source.windows.length, 3);
});

// ───────────────────── 汇总：[确保 active 唯一、DeepSeek 不变、失败计数隔离] ─────────────────────

test("#230 queryAccountUsage：DeepSeek 保持现状；账号级失败不计 failedCount；响应无敏感字段", async () => {
	const deepseekCalls = [];
	const fetchImpl = async (url, init) => {
		if (url === "https://api.deepseek.com/user/balance") {
			deepseekCalls.push(init.headers.authorization);
			return jsonResponse({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "12.50" }] });
		}
		if (url === "https://opencode.ai/zen/go/v1/usage") {
			if (init.headers.authorization === `Bearer ${SECRET_A}`) return jsonResponse(openCodeUsage(12, 40, 50));
			if (init.headers.authorization === `Bearer ${SECRET_B}`) {
				throw Object.assign(new Error(`timeout ${SECRET_B}`), { name: "TimeoutError" });
			}
			return jsonResponse({ error: "down" }, { ok: false, status: 503 });
		}
		throw new Error(`unexpected url ${url}`);
	};
	const ctx = makeCtx({
		settings: goSettings(),
		credentials: {
			async resolve(ref) {
				if (ref === "DEEPSEEK_API_KEY") return { value: "sk-deepseek-secret-key" };
				if (ref === GO_REFS.a) return { value: SECRET_A };
				if (ref === GO_REFS.b) return { value: SECRET_B };
				if (ref === GO_REFS.c) return { value: SECRET_C };
				return undefined;
			},
			async readRecord() { return undefined; },
		},
	});
	const body = await queryAccountUsage(ctx, {
		fetch: fetchImpl,
		loadCodexConnect: async () => fakeCodexModule({ accounts: CODEX_SUMMARIES, readError: { code: "OPENAI_CODEX_REAUTH_REQUIRED" } }),
	});
	assert.equal(body.ok, true);
	assert.equal(body.failedCount, 0, "账号级失败不计来源级 failedCount");
	assert.equal(body.availableCount, 3);
	assert.equal(body.failures, undefined);
	const byId = new Map(body.sources.map((source) => [source.id, source]));
	assert.deepEqual([...byId.keys()], ["deepseek", "codex", "opencode-go"]);
	const deepseek = byId.get("deepseek");
	assert.equal(deepseek.amount, "12.50");
	assert.equal(deepseek.currency, "CNY");
	assert.equal(deepseek.available, true);
	assert.equal(deepseek.accounts, undefined, "DeepSeek 不返回 accounts[]");
	assert.equal(deepseekCalls.length, 1);

	const codex = byId.get("codex");
	assertSingleActive(codex);
	assert.equal(codex.accounts[0].failure, "needs-relogin");
	const go = byId.get("opencode-go");
	assertSingleActive(go);
	assert.equal(go.accounts[0].failure, "timeout");
	assert.equal(go.accounts[1].available, true);
	assert.equal(go.accounts[2].failure, "provider-unavailable");

	const text = JSON.stringify(body);
	for (const secret of [
		"sk-deepseek-secret-key", SECRET_A, SECRET_B, SECRET_C,
		"DSH_OPENCODE_GO_ACCOUNT_TEST", "OPENCODE_GO_ACCOUNT", "Bearer ",
	]) {
		assert.equal(text.includes(secret), false, `响应不得包含 ${secret}`);
	}
	assert.equal(text.includes("sk-synthetic-secret"), false);
});

test("#230 queryAccountUsage：来源级失败计入 failedCount/failures（DeepSeek 失败同理）", async () => {
	const ctx = makeCtx({
		credentials: credentialsFor(new Map([["DEEPSEEK_API_KEY", "sk-deepseek-secret-key"]])),
	});
	const fetchImpl = async () => {
		throw Object.assign(new Error(`fail ${SECRET_A}`), { name: "TimeoutError" });
	};
	const body = await queryAccountUsage(ctx, {
		fetch: fetchImpl,
		loadCodexConnect: async () => { throw new Error("missing"); },
	});
	assert.equal(body.failedCount, 1);
	assert.equal(body.availableCount, 0);
	assert.equal(body.failures.length, 1);
	assert.equal(body.failures[0].id, "deepseek");
	assert.match(body.failures[0].reason, /^timeout（.+）$/);
	assert.equal(JSON.stringify(body).includes("sk-synthetic-secret"), false);
});

test("#230 queryDeepSeekUsage：单凭据来源保持现有投影", async () => {
	const ctx = makeCtx({ credentials: credentialsFor(new Map([["DEEPSEEK_API_KEY", "sk-deepseek-secret-key"]])) });
	const result = await queryDeepSeekUsage(ctx, {
		fetch: async () => jsonResponse({
			is_available: true,
			balance_infos: [
				{ currency: "USD", total_balance: "3.00" },
				{ currency: "CNY", total_balance: "12.50" },
			],
		}),
	});
	assert.equal(result.configured, true);
	assert.deepEqual(result.source, {
		id: "deepseek",
		title: "DeepSeek",
		kind: "balance",
		amount: "12.50",
		currency: "CNY",
		available: true,
	});
});

// ───────────────────── 缓存与刷新语义 ─────────────────────

test("#230 缓存：60 秒 TTL、refresh=1 强刷与 2 秒防连点、账号级失败仍缓存、来源级失败不缓存", async () => {
	let current = 1_000_000_000_000;
	const now = () => current;
	let calls = 0;
	let nextBody = { ok: true, failedCount: 0, sources: [{ id: "opencode-go", accounts: [{ id: "a", active: true, available: false, failure: "timeout" }] }] };
	const cache = createAccountUsageCache({
		query: async () => {
			calls += 1;
			return nextBody;
		},
		now,
	});

	// 首次查询 → 账号级失败（failedCount 0）仍缓存
	const first = await cache.get(false);
	assert.equal(calls, 1);
	assert.equal(first.sources[0].accounts[0].failure, "timeout");
	assert.equal(await cache.get(false), first);
	assert.equal(calls, 1, "60s 内复用快照");
	current += 59_999;
	await cache.get(false);
	assert.equal(calls, 1, "59.999s 仍在 TTL 内");
	current += 1;
	const afterTtl = await cache.get(false);
	assert.equal(calls, 2, "60s 后重新查询");
	assert.deepEqual(afterTtl, first);

	// refresh=1 绕过缓存；2 秒内再次 refresh 复用
	current += 1_000;
	await cache.get(true);
	assert.equal(calls, 3, "refresh=1 绕过 60s 快照");
	current += 1_500; // 距上次强刷 1.5s < 2s
	await cache.get(true);
	assert.equal(calls, 3, "2 秒内连点强刷复用快照");
	current += 600; // 距上次强刷 2.1s
	await cache.get(true);
	assert.equal(calls, 4, "超过 2 秒后 refresh=1 再次强刷");

	// 来源级失败（failedCount > 0）不缓存且清掉旧快照
	nextBody = { ok: true, failedCount: 1, sources: [], failures: [{ id: "codex", reason: "timeout（请求超时）" }] };
	current += 2_000;
	await cache.get(true);
	assert.equal(calls, 5);
	const failedAgain = await cache.get(false);
	assert.equal(calls, 6, "来源级失败不缓存");
	assert.equal(failedAgain.failedCount, 1);

	// 恢复成功后重新缓存
	nextBody = { ok: true, failedCount: 0, sources: [{ id: "codex", accounts: [] }] };
	await cache.get(false);
	assert.equal(calls, 7);
	await cache.get(false);
	assert.equal(calls, 7, "成功快照重新进入缓存");
});

test("#230 缓存：并发请求共享 in-flight；异常不缓存；强刷期间 TTL 不被旧快照污染", async () => {
	let current = 1_000_000_000_000;
	const now = () => current;
	let calls = 0;
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const cache = createAccountUsageCache({
		query: async () => {
			calls += 1;
			if (calls === 1) {
				await gate;
				return { ok: true, failedCount: 0, sources: [{ id: "deepseek" }] };
			}
			throw new Error("boom");
		},
		now,
	});
	const [a, b, c] = await Promise.all([
		cache.get(false),
		(async () => {
			const pending = cache.get(false);
			release();
			return pending;
		})(),
		cache.get(true),
	]);
	assert.equal(calls, 1, "并发请求共享 in-flight");
	assert.equal(a, b);
	assert.equal(b, c);
	// 强制刷新（新查询）抛错：请求失败且不留缓存
	current += 61_000;
	await assert.rejects(() => cache.get(false), /boom/);
	assert.equal(calls, 2);
	await assert.rejects(() => cache.get(true), /boom/);
	assert.equal(calls, 3, "异常不缓存，下次重试");
});
