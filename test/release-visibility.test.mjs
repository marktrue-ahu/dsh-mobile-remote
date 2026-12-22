// #221 R03：每制品「从请求时刻独立 60 分钟只读等待」的判定与 CLI 行为。
//
// 断言目标（不是 YAML 文本）：
//   1. deadline = min(请求+60 分钟, 总预算截止)，两者都以 RFC3339 UTC 计算；
//   2. 等待循环只读（适配器只有 listVersions 取样，不存在 publish 调用）；
//   3. 超时=unknown 阻断（退出码 1 + release-visibility-unknown），不重发；
//   4. 总预算已耗尽时**不取样**，直接阻断（构建把预算吃掉的场景）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_ARTIFACT_WAIT_MINUTES,
	DEFAULT_TOTAL_BUDGET_MINUTES,
	pollVisibility,
	visibilityPlan,
} from "../tools/release/lib/release-visibility.mjs";
import { fakeState, writeFakeState, PACKAGE_NAME } from "./helpers/release-fixtures.mjs";

const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(ROOT_DIR, "tools", "release", "release-gate.mjs");
const FAKE_ADAPTERS = path.join(ROOT_DIR, "test", "helpers", "fake-release-adapters.mjs");

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 14, 10, 0, 0);

function iso(ms) {
	return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function makeFixture(t, { versions = [], calls = true } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-visibility-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const root = path.join(dir, "repo");
	fs.mkdirSync(root, { recursive: true });
	fs.writeFileSync(path.join(root, "package.json"), `${JSON.stringify({ name: PACKAGE_NAME, version: "3.4.2-alpha.1" }, null, 2)}\n`);
	const state = fakeState({ releaseMeta: null });
	state.npm.versions = versions;
	const stateFile = writeFakeState(dir, state);
	const callsFile = calls ? path.join(dir, "fake-calls.jsonl") : null;
	return { dir, root, stateFile, callsFile };
}

function run(fixture, args, envExtra = {}) {
	const env = {
		...process.env,
		DSH_RELEASE_FAKE_STATE: fixture.stateFile,
		...(fixture.callsFile ? { DSH_RELEASE_FAKE_CALLS: fixture.callsFile } : {}),
		...envExtra,
	};
	return spawnSync(process.execPath, [CLI, ...args, "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json"], {
		encoding: "utf8",
		env,
	});
}

function calls(fixture) {
	if (!fixture.callsFile || !fs.existsSync(fixture.callsFile)) return [];
	return fs.readFileSync(fixture.callsFile, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

// ── 纯判定 ────────────────────────────────────────────────────────────────────────

test("R03 默认值：单制品 60 分钟、总预算 190 分钟（含构建）", () => {
	assert.equal(DEFAULT_ARTIFACT_WAIT_MINUTES, 60);
	assert.equal(DEFAULT_TOTAL_BUDGET_MINUTES, 190);
});

test("R03 计划：deadline 取「请求+60 分钟」与「总预算截止」的较早者", () => {
	// 构建 10 分钟、总预算 190 → 预算截止 = T0+190；请求 T0+10 → 等待截止 T0+70；单制品截止 T0+70。
	const early = visibilityPlan({
		requestedAt: iso(T0 + 10 * MINUTE),
		waitMinutes: 60,
		budgetStartedAt: iso(T0),
		budgetMinutes: 190,
		now: T0 + 10 * MINUTE,
	});
	assert.equal(early.ok, true);
	assert.equal(early.binding, "wait");
	assert.equal(early.deadlineMs, T0 + 70 * MINUTE);
	assert.equal(early.expired, false);
	assert.equal(early.remainingMs, 60 * MINUTE);

	// 构建 150 分钟才发出请求：单制品 60 分钟会越过总预算 → 以预算截止 T0+190 为准（只剩 40 分钟）。
	const late = visibilityPlan({
		requestedAt: iso(T0 + 150 * MINUTE),
		waitMinutes: 60,
		budgetStartedAt: iso(T0),
		budgetMinutes: 190,
		now: T0 + 150 * MINUTE,
	});
	assert.equal(late.binding, "budget");
	assert.equal(late.deadlineMs, T0 + 190 * MINUTE);
	assert.equal(late.remainingMs, 40 * MINUTE);

	// 请求时预算已经用尽 → 立即过期（expired，不取样）。
	const exhausted = visibilityPlan({
		requestedAt: iso(T0 + 200 * MINUTE),
		waitMinutes: 60,
		budgetStartedAt: iso(T0),
		budgetMinutes: 190,
		now: T0 + 200 * MINUTE,
	});
	assert.equal(exhausted.expired, true);
	assert.equal(exhausted.binding, "budget");
});

test("R03 计划：非法时间/分钟一律拒绝（本地时区字符串不认）", () => {
	const bad = visibilityPlan({ requestedAt: "2026-12-14 10:00:00", waitMinutes: 60 });
	assert.equal(bad.ok, false);
	assert.ok(bad.reasons.some((entry) => entry.code === "visibility-requested-at-invalid"));
	const noOffset = visibilityPlan({ requestedAt: "2026-12-14T10:00:00+08:00", waitMinutes: 60 });
	assert.equal(noOffset.ok, false);
	const zero = visibilityPlan({ requestedAt: iso(T0), waitMinutes: 0 });
	assert.equal(zero.ok, false);
	assert.ok(zero.reasons.some((entry) => entry.code === "visibility-wait-invalid"));
	const badBudget = visibilityPlan({ requestedAt: iso(T0), waitMinutes: 60, budgetStartedAt: "nope", budgetMinutes: 190 });
	assert.equal(badBudget.ok, false);
	assert.ok(badBudget.reasons.some((entry) => entry.code === "visibility-budget-started-at-invalid"));
});

test("R03 轮询：可见即返回；取样抛错不当作可见；sleep 不越过 deadline", async () => {
	const samples = [];
	let now = T0;
	const sleeps = [];
	const result = await pollVisibility({
		deadlineMs: T0 + 5 * MINUTE,
		intervalMs: 10_000,
		now: () => now,
		sleep: (ms) => {
			sleeps.push(ms);
			now += ms;
			return Promise.resolve();
		},
		isVisible: () => {
			samples.push(now);
			return samples.length >= 3;
		},
	});
	assert.equal(result.visible, true);
	assert.equal(result.attempts, 3);
	assert.deepEqual(sleeps, [10_000, 10_000]);

	// 抛错继续等，截止后返回 timedOut + unknown reason。
	sleeps.length = 0;
	now = T0;
	const failing = await pollVisibility({
		deadlineMs: T0 + 30_000,
		intervalMs: 10_000,
		now: () => now,
		sleep: (ms) => {
			sleeps.push(ms);
			now += ms;
			return Promise.resolve();
		},
		isVisible: () => {
			throw new Error("registry 503");
		},
	});
	assert.equal(failing.visible, false);
	assert.equal(failing.timedOut, true);
	assert.equal(failing.reason.code, "release-visibility-unknown");
	assert.equal(failing.lastError, "registry 503");
	// 最后一次 sleep 必须被裁剪到剩余时间，避免越过总预算。
	assert.equal(Math.max(...sleeps), 10_000);
	now = T0;
	const capped = await pollVisibility({
		deadlineMs: T0 + 4_000,
		intervalMs: 10_000,
		now: () => now,
		sleep: (ms) => {
			sleeps.push(ms);
			now += ms;
			return Promise.resolve();
		},
		isVisible: () => false,
	});
	assert.equal(capped.timedOut, true);
	assert.equal(sleeps.at(-1), 4_000);
});

// ── CLI 行为（公开入口）────────────────────────────────────────────────────────────

test("R03 CLI：已可见 → PASS，且等待过程零写入（只读取样）", (t) => {
	const fixture = makeFixture(t, { versions: ["3.4.2-alpha.1", "3.4.2-alpha.1-app"] });
	const startedAt = Date.now();
	const result = run(fixture, [
		"wait-visible", "--version", "3.4.2-alpha.1",
		"--requested-at", iso(startedAt),
		"--wait-minutes", "60",
	]);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	const payload = JSON.parse(result.stdout);
	assert.equal(payload.verdict, "visible");
	assert.equal(payload.readonly, true);
	assert.ok(payload.attempts >= 1);
	const npmCalls = calls(fixture).filter((entry) => entry.kind.startsWith("npm."));
	assert.deepEqual(npmCalls.map((entry) => entry.kind), ["npm.listVersions"], "等待只允许只读 listVersions");
	assert.equal(npmCalls.filter((entry) => /publish|distTag/.test(entry.kind)).length, 0, "等待里不得出现任何写调用");
});

test("R03 CLI：不可见且单制品 60 分钟已过 → unknown 阻断，退出码 1，零写入", (t) => {
	const fixture = makeFixture(t, { versions: ["3.4.2-alpha.1"] });
	const requestedAt = Date.now() - 61 * MINUTE;
	const result = run(fixture, [
		"wait-visible", "--version", "3.4.2-alpha.1-app",
		"--requested-at", iso(requestedAt),
	]);
	assert.equal(result.status, 1, result.stdout + result.stderr);
	const payload = JSON.parse(result.stdout);
	assert.equal(payload.verdict, "unknown");
	assert.equal(payload.binding, "wait");
	assert.ok(payload.reasons.some((entry) => entry.code === "release-visibility-unknown"));
	assert.equal(calls(fixture).filter((entry) => /publish|distTag/.test(entry.kind)).length, 0);
});

test("R03 CLI：总预算耗尽 → 直接阻断且不取样（构建吃掉预算）", (t) => {
	const fixture = makeFixture(t, { versions: ["3.4.2-alpha.1"] });
	const now = Date.now();
	const result = run(fixture, [
		"wait-visible", "--version", "3.4.2-alpha.1",
		"--requested-at", iso(now),
		"--wait-minutes", "60",
		"--budget-started-at", iso(now - 200 * MINUTE),
		"--budget-minutes", "190",
	]);
	assert.equal(result.status, 1, result.stdout + result.stderr);
	const payload = JSON.parse(result.stdout);
	assert.equal(payload.verdict, "unknown");
	assert.equal(payload.deadline.binding, "budget");
	assert.deepEqual(calls(fixture), [], "预算耗尽后不得再打 registry（避免无意义的 60 分钟等待）");
});

test("R03 CLI：非 UTC 请求时刻 → 参数拒绝（不进入等待）", (t) => {
	const fixture = makeFixture(t, { versions: ["3.4.2-alpha.1"] });
	const result = run(fixture, [
		"wait-visible", "--version", "3.4.2-alpha.1",
		"--requested-at", "2026-12-14T10:00:00+08:00",
	]);
	assert.equal(result.status, 1, result.stdout + result.stderr);
	assert.ok(JSON.parse(result.stdout).reasons.some((entry) => entry.code === "visibility-requested-at-invalid"));
});
