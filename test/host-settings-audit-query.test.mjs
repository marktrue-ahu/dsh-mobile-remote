// #249 T11：宿主审计查询（稳定游标、过滤、快照、DTO 白名单、留存/过期/重启）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostSettingsAuditStore, settingsAuditPath } from "../lib/settings/host-settings-audit.js";

const rid = (n = 1) => `123e4567-e89b-42d3-a456-${String(426614174000 + (Number(n) % 1000)).padStart(12, "0")}`;
const field = (pathTemplate = "title", action = "set") => ({ pathTemplate, action });
const entry = (overrides = {}) => ({
	ns: "aten-notes",
	fields: [field()],
	requestId: rid(1),
	source: "mobile",
	...overrides,
});

const withStore = async (fn, clock = { t: Date.parse("2026-12-01T00:00:00.000Z") }) => {
	const profileDir = await mkdtemp(join(tmpdir(), "dsh-mobile-audit-query-"));
	const store = createHostSettingsAuditStore({ profileDir, now: () => clock.t });
	try {
		return await fn({ store, profileDir, clock });
	} finally {
		store.close();
		await rm(profileDir, { recursive: true, force: true }).catch(() => {});
	}
};

test("审计查询：倒序/分页/过滤 AND/同毫秒追加顺序/新增不插队/finish 原位更新/已清理跳过", async () => {
	await withStore(async ({ store, clock }) => {
		const a = store.record({ ...entry({ requestId: rid(1), ns: "aten-notes" }), result: "applied" });
		clock.t += 1;
		const b = store.record({ ...entry({ requestId: rid(2), ns: "other-ns" }), result: "rejected", reasonCode: "policy-denied" });
		const c = store.record({ ...entry({ requestId: rid(3), ns: "aten-notes" }), result: "failed" });
		const pending = store.begin({ ns: "aten-notes", fields: [field("count", "unset")], requestId: rid(4), source: "mobile" });
		// 首查 limit=2：倒序 [pending, c]，nextCursor 指向 [b, a]
		const p1 = store.query({ limit: 2, authContext: "caller-A" });
		assert.equal(p1.ok, true);
		assert.deepEqual(p1.items.map((x) => x.id), [pending.id, c.id]);
		assert.equal(p1.items[0].result, "pending");
		assert.equal(p1.items[1].result, "failed", "旧 failed 保留单列");
		assert.deepEqual(p1.retention, { maxRecords: 500, maxDays: 90 });
		assert.ok(p1.nextCursor);
		// 快照后新增写不插队
		clock.t += 1;
		const d = store.record({ ...entry({ requestId: rid(5), ns: "aten-notes" }), result: "conflict", reasonCode: "revision-conflict" });
		// finish 原位更新 pending -> applied，第二页应读取最新终态
		store.finish(pending.id, { result: "applied", revisionAfter: 8 });
		const p2 = store.query({ limit: 2, cursor: p1.nextCursor, authContext: "caller-A" });
		assert.equal(p2.ok, true);
		assert.deepEqual(p2.items.map((x) => x.id), [b.id, a.id], "新增记录不插入快照向量");
		assert.equal(p2.items[0].reasonCode, "policy-denied");
		assert.equal(p2.nextCursor, null);
		// 全量首查包含 finish 后状态与新记录
		const all = store.query({ limit: 10, authContext: "caller-A" });
		assert.deepEqual(all.items.map((x) => x.id), [d.id, pending.id, c.id, b.id, a.id]);
		assert.equal(all.items.find((x) => x.id === pending.id).result, "applied");
		assert.equal(all.items.find((x) => x.id === pending.id).revisionAfter, 8);
		// AND 过滤
		const byNs = store.query({ limit: 10, ns: "aten-notes", authContext: "caller-A" });
		assert.deepEqual(byNs.items.map((x) => x.id), [d.id, pending.id, c.id, a.id]);
		const byReq = store.query({ limit: 10, ns: "aten-notes", requestId: rid(3), authContext: "caller-A" });
		assert.deepEqual(byReq.items.map((x) => x.id), [c.id]);
		const none = store.query({ limit: 10, ns: "other-ns", requestId: rid(3), authContext: "caller-A" });
		assert.deepEqual(none.items, []);
		assert.equal(none.nextCursor, null);
	});
});

test("审计查询 DTO：逐项白名单重建，拒绝值/密钥/ref/摘要/长度/掩码/异常/IP/owner/票据/未知 reason", async () => {
	await withStore(async ({ store, profileDir }) => {
		const sentinel = "SECRET-SENTINEL-T11-999";
		store.record({
			...entry({
				fields: [{ pathTemplate: "apiKey", action: "set", value: sentinel, secret: sentinel }],
				ns: "aten-notes",
				requestId: rid(11),
				source: "mobileDedicated",
				reasonCode: "some-unknown-reason",
				value: sentinel,
				ref: "DEEPSEEK_API_KEY",
				masked: "****",
				length: 12,
				digest: "abc",
				error: sentinel,
				ip: "192.168.50.99",
				owner: { pid: 123 },
				ticket: "ticket-secret",
				revisionBefore: 3,
				revisionAfter: 4,
			}),
			result: "applied",
		});
		const res = store.query({ limit: 10, authContext: "caller-A" });
		assert.equal(res.ok, true);
		assert.equal(res.items.length, 1);
		const item = res.items[0];
		assert.deepEqual(Object.keys(item).sort(), ["at", "fields", "id", "ns", "requestId", "result", "revisionAfter", "revisionBefore", "source"].sort());
		assert.equal(item.source, "mobileDedicated");
		assert.equal(item.fields.length, 1);
		assert.deepEqual(Object.keys(item.fields[0]).sort(), ["action", "pathTemplate"]);
		assert.equal(JSON.stringify(item).includes(sentinel), false);
		assert.equal(JSON.stringify(item).includes("DEEPSEEK_API_KEY"), false);
		assert.equal(JSON.stringify(item).includes("192.168.50.99"), false);
		assert.equal("reasonCode" in item, false, "未知 reasonCode 必须省略");
		const raw = JSON.stringify(res);
		for (const leak of [sentinel, "DEEPSEEK_API_KEY", "****", "ticket-secret", "192.168.50.99", "some-unknown-reason"]) {
			assert.equal(raw.includes(leak), false, `DTO 不得泄漏 ${leak}`);
		}
		// 落盘本身也不含额外字段或值
		const rawFile = fs.readFileSync(settingsAuditPath(profileDir), "utf8");
		for (const leak of [sentinel, "DEEPSEEK_API_KEY", "ticket-secret", "192.168.50.99"]) {
			assert.equal(rawFile.includes(leak), false, `审计文件不得保存 ${leak}`);
		}
	});
});

test("审计查询游标：绑定调用方/过滤条件；非法 400；过期/淘汰/重启 410；参数非法 400", async () => {
	await withStore(async ({ store, profileDir, clock }) => {
		for (let i = 0; i < 3; i += 1) {
			store.record({ ...entry({ requestId: rid(20 + i) }), result: "applied" });
		}
		const p1 = store.query({ limit: 1, authContext: "caller-A" });
		assert.ok(p1.nextCursor);
		// 错筛选/调用方/坏游标 -> 400
		assert.deepEqual(store.query({ limit: 1, cursor: p1.nextCursor, ns: "aten-notes", authContext: "caller-A" }), { ok: false, status: 400, error: "invalid-cursor" });
		assert.deepEqual(store.query({ limit: 1, cursor: p1.nextCursor, authContext: "caller-B" }), { ok: false, status: 400, error: "invalid-cursor" });
		assert.deepEqual(store.query({ limit: 1, cursor: "not-a-valid-cursor", authContext: "caller-A" }), { ok: false, status: 400, error: "invalid-cursor" });
		assert.equal(store.query({ limit: 0, authContext: "caller-A" }).status, 400);
		assert.equal(store.query({ limit: 101, authContext: "caller-A" }).status, 400);
		assert.equal(store.query({ limit: 1, ns: "bad ns", authContext: "caller-A" }).status, 400);
		assert.equal(store.query({ limit: 1, requestId: "not-uuid", authContext: "caller-A" }).status, 400);
		// 5 分钟过期 -> 410
		clock.t += 5 * 60 * 1000 + 1;
		assert.deepEqual(store.query({ limit: 1, cursor: p1.nextCursor, authContext: "caller-A" }), { ok: false, status: 410, error: "cursor-expired" });
		// 淘汰：创建 >64 个快照后最早快照 410
		clock.t += 1;
		for (let i = 0; i < 3; i += 1) store.record({ ...entry({ requestId: rid(40 + i) }), result: "applied" });
		const oldest = store.query({ limit: 1, authContext: "caller-A" });
		for (let i = 0; i < 64; i += 1) {
			clock.t += 1;
			store.record({ ...entry({ requestId: rid(100 + i) }), result: "applied" });
			const snap = store.query({ limit: 1, authContext: "caller-A" });
			assert.ok(snap.nextCursor);
		}
		assert.deepEqual(store.query({ limit: 1, cursor: oldest.nextCursor, authContext: "caller-A" }), { ok: false, status: 410, error: "cursor-expired" });
		// 重启/新实例：旧游标 410
		const live = store.query({ limit: 1, authContext: "caller-A" });
		assert.ok(live.nextCursor);
		const next = createHostSettingsAuditStore({ profileDir, now: () => clock.t });
		try {
			assert.deepEqual(next.query({ limit: 1, cursor: live.nextCursor, authContext: "caller-A" }), { ok: false, status: 410, error: "cursor-expired" });
			assert.equal(next.status().available, true);
		} finally {
			next.close();
		}
	});
});

test("审计查询留存：超 90 天终态不展示；活跃旧 pending 内部保留但不对外展示；close 后 503", async () => {
	const clock = { t: Date.parse("2026-09-01T00:00:00.000Z") };
	await withStore(async ({ store, profileDir }) => {
		const oldDone = store.record({ ...entry({ requestId: rid(60) }), result: "applied" });
		const oldPending = store.begin({ ns: "aten-notes", fields: [field()], requestId: rid(61), source: "mobile" });
		clock.t = Date.parse("2026-12-01T00:00:00.000Z");
		const fresh = store.record({ ...entry({ requestId: rid(62) }), result: "rejected", reasonCode: "policy-denied" });
		const res = store.query({ limit: 50, authContext: "caller-A" });
		assert.equal(res.ok, true);
		assert.deepEqual(res.items.map((x) => x.id), [fresh.id], "超龄终态与旧 pending 均不对外展示");
		const raw = JSON.parse(fs.readFileSync(settingsAuditPath(profileDir), "utf8"));
		assert.equal(raw.records.some((r) => r.id === oldDone.id), false, "超龄终态被清理");
		assert.equal(raw.records.some((r) => r.id === oldPending.id && r.result === "pending"), true, "活跃 pending 内部保留");
		store.finish(oldPending.id, { result: "applied" });
		const res2 = store.query({ limit: 50, authContext: "caller-A" });
		assert.deepEqual(res2.items.map((x) => x.id), [fresh.id], "已 finalize 的旧 pending 也不展示");
		store.close();
		const after = store.query({ limit: 50, authContext: "caller-A" });
		assert.deepEqual(after, { ok: false, status: 503, error: "audit-unavailable" });
	}, clock);
});

test("审计 500 pending 容量边界：第 501 个 begin 拒绝新写但已有 pending 仍可 finish；不关闭存储", async () => {
	await withStore(async ({ store }) => {
		const ids = [];
		for (let i = 0; i < 500; i += 1) {
			ids.push(store.begin({ ...entry({ requestId: rid(300 + (i % 100)) }), source: "mobile" }).id);
		}
		assert.equal(ids.length, 500);
		assert.throws(() => store.begin({ ...entry({ requestId: rid(999) }), source: "mobile" }), /capacity/, "500 活跃 pending 满额必须拒绝新写");
		assert.equal(store.status().available, true, "容量拒绝不得关闭审计/存储");
		const finished = store.finish(ids[0], { result: "applied", revisionAfter: 1 });
		assert.equal(finished.result, "applied", "已有 pending 仍可 finish");
		const next = store.begin({ ...entry({ requestId: rid(998) }), source: "mobile" });
		assert.ok(next.id, "释放一个 pending 名额后允许新写");
		const raw = store.query({ limit: 100, authContext: "caller-A" });
		assert.equal(raw.ok, true);
		assert.equal(raw.items.length, 100);
	});
});

test("审计 DTO 严格校验：非 UUID id 跳过、非安全整数 revision 省略、非可信静态路径/动态值折叠 unknown，可信静态/`*`/unknown 保留", async () => {
	await withStore(async ({ store, profileDir, clock }) => {
		const at = new Date(clock.t).toISOString();
		const raw = {
			version: 1,
			records: [
				{
					id: "not-uuid",
					at,
					source: "mobile",
					ns: "aten-notes",
					fields: [{ pathTemplate: "title", action: "set" }],
					result: "applied",
					requestId: rid(700),
				},
				{
					id: "123e4567-e89b-42d3-a456-426614174777",
					at,
					source: "mobile",
					ns: "aten-notes",
					fields: [
						{ pathTemplate: "title", action: "set" },
						{ pathTemplate: "providers.*.displayName", action: "set" },
						{ pathTemplate: "*", action: "unset" },
						{ pathTemplate: "unknown", action: "set" },
						{ pathTemplate: "accounts.alice", action: "set" },
						{ pathTemplate: "providers.deepseek.rawAccount", action: "unset" },
					],
					result: "applied",
					requestId: rid(701),
					revisionBefore: 9007199254740992,
					revisionAfter: 4,
				},
			],
			owners: {},
		};
		await writeFile(settingsAuditPath(profileDir), JSON.stringify(raw), { mode: 0o600 });
		const res = store.query({ limit: 10, authContext: "caller-A" });
		assert.equal(res.ok, true);
		assert.equal(res.items.length, 1, "非 UUID id 记录不得输出");
		const item = res.items[0];
		assert.equal(item.id, "123e4567-e89b-42d3-a456-426614174777");
		assert.equal(item.revisionBefore, undefined, "非安全整数 revision 不得输出");
		assert.equal(item.revisionAfter, 4);
		assert.deepEqual(item.fields.map((f) => f.pathTemplate), [
			"title", "providers.*.displayName", "*", "unknown", "unknown", "unknown",
		]);
		assert.equal(JSON.stringify(res).includes("alice"), false);
		assert.equal(JSON.stringify(res).includes("rawAccount"), false);
	});
});

test("审计游标进程重启：独立 Node 进程生成游标，新进程（不同 kid/签名密钥）返回 410 cursor-expired", async () => {
	const profileDir = await mkdtemp(join(tmpdir(), "dsh-mobile-audit-restart-"));
	const moduleUrl = new URL("../lib/settings/host-settings-audit.js", import.meta.url).href;
	const script = `
	const { createHostSettingsAuditStore } = await import(process.env.AUDIT_MODULE_URL);
	const store = createHostSettingsAuditStore({ profileDir: process.env.AUDIT_PROFILE_DIR });
	let sid = process.env.AUDIT_MODE === "create";
	if (sid) {
		for (let i = 0; i < 3; i += 1) store.record({ ns: "aten-notes", fields: [{ pathTemplate: "title", action: "set" }], requestId: "123e4567-e89b-42d3-a456-42661417400" + i, source: "mobile", result: "applied" });
		const q = store.query({ limit: 1, authContext: "caller-A" });
		process.stdout.write(JSON.stringify({ cursor: q.nextCursor, kid: q.nextCursor.split(".")[0], count: q.items.length }));
	} else {
		const q = store.query({ limit: 1, cursor: process.env.AUDIT_CURSOR, authContext: "caller-A" });
		process.stdout.write(JSON.stringify(q));
	}
	store.close();
	`;
	try {
		const created = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
			env: { ...process.env, AUDIT_MODE: "create", AUDIT_MODULE_URL: moduleUrl, AUDIT_PROFILE_DIR: profileDir },
			encoding: "utf8",
		}));
		assert.equal(created.count, 1);
		assert.match(created.kid, /^[0-9a-f]{16}$/);
		assert.match(created.cursor, /^[0-9a-f]{16}\./);
		const resumed = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
			env: { ...process.env, AUDIT_MODE: "resume", AUDIT_MODULE_URL: moduleUrl, AUDIT_PROFILE_DIR: profileDir, AUDIT_CURSOR: created.cursor },
			encoding: "utf8",
		}));
		assert.deepEqual(resumed, { ok: false, status: 410, error: "cursor-expired" }, "旧进程 kid/签名密钥必须按 410 过期处理，不得 400 或恢复旧快照");
	} finally {
		await rm(profileDir, { recursive: true, force: true }).catch(() => {});
	}
});
