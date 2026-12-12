// `tools/recheck-release-intent.mjs` 迟到复核测试（issue #219 P2-2）。
//
// 夹具仓库 + 假 npm 适配器：确认 unknown 只依据 registry versions/time/dist.integrity
// 收敛；默认只读，只有 --write 才写台账；证据不足时不判 failed。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { FAKE_ADAPTERS, buildPolicySeed, fixtureIntegrity, writeFakeState } from "./helpers/release-fixtures.mjs";
import { serializeBuildPolicy } from "../tools/lib/release-policy.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(ROOT, "tools", "recheck-release-intent.mjs");
const TAG = "v3.2.4-alpha.2";
const PLUGIN_VERSION = "3.2.4-alpha.2";
const CARRIER_VERSION = "3.2.4-alpha.2-app";
const CARRIER_INTEGRITY = fixtureIntegrity("recheck-carrier");

function makeRecheckFixture(t, { status = "unknown", publishPhase = undefined, versions = [], carrierIntegrity = CARRIER_INTEGRITY, versionTimes = {}, timeError = null } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-recheck-intent-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const root = path.join(dir, "repo");
	fs.mkdirSync(root, { recursive: true });
	fs.writeFileSync(path.join(root, "package.json"), `${JSON.stringify({ name: "@marktrue/dsh-mobile-remote" })}\n`);
	const policy = buildPolicySeed({
		intents: [{
			tag: TAG,
			pluginVersion: PLUGIN_VERSION,
			carrierVersion: CARRIER_VERSION,
			build: 33,
			integrity: CARRIER_INTEGRITY,
			status,
			...(publishPhase ? { publishPhase } : {}),
		}],
	});
	const policyFile = path.join(dir, "build-policy.json");
	fs.writeFileSync(policyFile, serializeBuildPolicy(policy));
	const metadata = {};
	if (carrierIntegrity !== null) metadata[CARRIER_VERSION] = { version: CARRIER_VERSION, dist: { integrity: carrierIntegrity } };
	const state = {
		npm: { versions, metadata, distTags: {}, versionTimes },
		...(timeError ? { npmVersionTimesError: timeError } : {}),
	};
	const stateFile = writeFakeState(dir, state);
	return { dir, root, policyFile, stateFile, env: { ...process.env, DSH_RELEASE_FAKE_STATE: stateFile } };
}

function run(fixture, extra = []) {
	return spawnSync(process.execPath, [
		CLI, "--root", fixture.root, "--policy", fixture.policyFile, "--tag", TAG,
		"--adapters", FAKE_ADAPTERS, "--json", ...extra,
	], { encoding: "utf8", env: fixture.env });
}

function readPolicy(fixture) {
	return JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
}

test("recheck: both artifacts visible with matching integrity → published, read-only by default", (t) => {
	const fixture = makeRecheckFixture(t, {
		versions: [PLUGIN_VERSION, CARRIER_VERSION],
		versionTimes: { [PLUGIN_VERSION]: "2026-12-10T15:12:00.000Z", [CARRIER_VERSION]: "2026-12-10T15:12:00.000Z" },
	});
	const result = run(fixture);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	const parsed = JSON.parse(result.stdout);
	assert.equal(parsed.conclusion, "published");
	assert.equal(parsed.markStatus, "published");
	assert.equal(parsed.integrity, CARRIER_INTEGRITY);
	assert.equal(parsed.wrote, null, "默认只读，不写台账");
	assert.equal(readPolicy(fixture).intents.at(-1).status, "unknown", "未 --write 时台账保持不变");

	const written = run(fixture, ["--write"]);
	assert.equal(written.status, 0, written.stdout + written.stderr);
	const writtenResult = JSON.parse(written.stdout);
	assert.equal(writtenResult.wrote, true);
	const policy = readPolicy(fixture);
	assert.equal(policy.intents.at(-1).status, "published");
	assert.equal(policy.intents.at(-1).integrity, CARRIER_INTEGRITY);
});

test("recheck: only carrier visible → carrier-published（半发布，可 resume 续跑插件）", (t) => {
	const fixture = makeRecheckFixture(t, {
		publishPhase: "carrier",
		versions: [CARRIER_VERSION],
		versionTimes: { [CARRIER_VERSION]: "2026-12-10T15:12:00.000Z" },
	});
	const result = run(fixture, ["--write"]);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	const parsed = JSON.parse(result.stdout);
	assert.equal(parsed.conclusion, "carrier-published");
	assert.equal(parsed.markStatus, "carrier-published");
	assert.equal(readPolicy(fixture).intents.at(-1).status, "carrier-published");
});

test("recheck: absence is a negative snapshot → inconclusive (never failed); accepted-not-visible → inconclusive", (t) => {
	// versions 与 time 都没有条目：只是「当前没看到」，不是「确认未接受」。
	// 终态 failed 会解除全局阻断并允许重发，必须保持 unknown。
	const absent = makeRecheckFixture(t, {
		versions: [],
		versionTimes: { created: "2026-01-01T00:00:00.000Z" },
	});
	const absentResult = run(absent, ["--write"]);
	assert.equal(absentResult.status, 2, absentResult.stdout + absentResult.stderr);
	const absentParsed = JSON.parse(absentResult.stdout);
	assert.equal(absentParsed.conclusion, "inconclusive");
	assert.ok(absentParsed.reasons.some((item) => item.code === "release-visibility-absence-inconclusive"));
	assert.match(absentParsed.hint, /保持 unknown/);
	assert.equal(readPolicy(absent).intents.at(-1).status, "unknown", "absence 不得写 failed");

	// 已接受但尚未收敛：必须继续等待，不得写 failed。
	const pending = makeRecheckFixture(t, {
		versions: [],
		versionTimes: { [CARRIER_VERSION]: "2026-12-10T15:12:00.000Z" },
	});
	const inconclusive = run(pending, ["--write"]);
	assert.equal(inconclusive.status, 2, inconclusive.stdout + inconclusive.stderr);
	const parsed = JSON.parse(inconclusive.stdout);
	assert.equal(parsed.conclusion, "inconclusive");
	assert.ok(parsed.reasons.some((item) => item.code === "release-visibility-pending"));
	assert.equal(readPolicy(pending).intents.at(-1).status, "unknown", "证据不足不得写台账");
});

test("recheck: time unavailable or integrity mismatch fail closed", (t) => {
	const noTime = makeRecheckFixture(t, { versions: [], versionTimes: {}, timeError: "npm view time failed" });
	const insufficient = run(noTime, ["--write"]);
	assert.equal(insufficient.status, 2, insufficient.stdout + insufficient.stderr);
	assert.equal(JSON.parse(insufficient.stdout).conclusion, "inconclusive");
	assert.equal(readPolicy(noTime).intents.at(-1).status, "unknown");

	// integrity 不符：人工处置，不写 failed（failed 可复用同 tag、会解除全局阻断）。
	const mismatch = makeRecheckFixture(t, {
		versions: [PLUGIN_VERSION, CARRIER_VERSION],
		carrierIntegrity: fixtureIntegrity("other"),
		versionTimes: { [CARRIER_VERSION]: "2026-12-10T15:12:00.000Z" },
	});
	const mismatched = run(mismatch, ["--write"]);
	assert.equal(mismatched.status, 1, mismatched.stdout + mismatched.stderr);
	const parsed = JSON.parse(mismatched.stdout);
	assert.equal(parsed.conclusion, "manual");
	assert.equal(parsed.markStatus, null);
	assert.ok(parsed.reasons.some((item) => item.code === "carrier-integrity-mismatch"));
	assert.match(parsed.hint, /人工/);
	assert.equal(readPolicy(mismatch).intents.at(-1).status, "unknown", "mismatch 不得写 failed");
});

test("recheck: plugin-phase attempt + only carrier visible is inconclusive (no downgrade)", (t) => {
	const fixture = makeRecheckFixture(t, {
		status: "publishing",
		publishPhase: "plugin",
		versions: [CARRIER_VERSION],
		versionTimes: { [CARRIER_VERSION]: "2026-12-10T15:12:00.000Z" },
	});
	const result = run(fixture, ["--write"]);
	assert.equal(result.status, 2, result.stdout + result.stderr);
	const parsed = JSON.parse(result.stdout);
	assert.equal(parsed.conclusion, "inconclusive");
	assert.ok(parsed.reasons.some((item) => item.code === "release-attempt-phase-unresolved"));
	assert.equal(readPolicy(fixture).intents.at(-1).status, "publishing", "不得降级为 carrier-published");
});

test("recheck: authoritative rejection code converges to failed; publishing intents are recheckable", (t) => {
	// 请求到达 registry 被明确拒绝：必须有可核验日志证据才允许 failed。
	const rejected = makeRecheckFixture(t, {
		versions: [],
		versionTimes: { created: "2026-01-01T00:00:00.000Z" },
	});
	// 只有人工字符串、没有日志 → manual，不写 failed。
	const noLog = run(rejected, ["--write", "--rejection-code", "E403"]);
	assert.equal(noLog.status, 1, noLog.stdout + noLog.stderr);
	assert.equal(JSON.parse(noLog.stdout).conclusion, "manual");
	assert.equal(readPolicy(rejected).intents.at(-1).status, "unknown", "缺证据不得写 failed");

	const logFile = path.join(rejected.dir, "npm-publish.log");
	fs.writeFileSync(logFile, "npm error code E403\nnpm error 403 Forbidden\n");
	const rejectedResult = run(rejected, ["--write", "--rejection-code", "E403", "--rejection-log", logFile]);
	assert.equal(rejectedResult.status, 0, rejectedResult.stdout + rejectedResult.stderr);
	assert.equal(JSON.parse(rejectedResult.stdout).conclusion, "failed");
	assert.equal(readPolicy(rejected).intents.at(-1).status, "failed");

	// time 不可读时，即使有拒绝码 + 日志也不得判 failed。
	const noTimeReject = makeRecheckFixture(t, {
		versions: [],
		versionTimes: {},
		timeError: "npm view time failed",
	});
	const noTimeLog = path.join(noTimeReject.dir, "npm-publish.log");
	fs.writeFileSync(noTimeLog, "npm error code E403\n");
	const noTimeResult = run(noTimeReject, ["--write", "--rejection-code", "E403", "--rejection-log", noTimeLog]);
	assert.equal(noTimeResult.status, 2, noTimeResult.stdout + noTimeResult.stderr);
	assert.equal(JSON.parse(noTimeResult.stdout).conclusion, "inconclusive");
	assert.equal(readPolicy(noTimeReject).intents.at(-1).status, "unknown");

	// 中断残留的 publishing：与 unknown 同一复核语义，definitive 可见即可收敛。
	const publishing = makeRecheckFixture(t, {
		status: "publishing",
		versions: [PLUGIN_VERSION, CARRIER_VERSION],
		versionTimes: { [PLUGIN_VERSION]: "2026-12-10T15:12:00.000Z", [CARRIER_VERSION]: "2026-12-10T15:12:00.000Z" },
	});
	const publishingResult = run(publishing, ["--write"]);
	assert.equal(publishingResult.status, 0, publishingResult.stdout + publishingResult.stderr);
	assert.equal(JSON.parse(publishingResult.stdout).conclusion, "published");
	assert.equal(readPolicy(publishing).intents.at(-1).status, "published");
});

test("recheck: only unknown/publishing intents are rechecked; missing intent fails closed", (t) => {
	const published = makeRecheckFixture(t, { status: "published", versions: [PLUGIN_VERSION, CARRIER_VERSION] });
	const notUnknown = run(published);
	assert.equal(notUnknown.status, 1);
	assert.equal(JSON.parse(notUnknown.stdout).conclusion, "not-unknown");

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-recheck-missing-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const root = path.join(dir, "repo");
	fs.mkdirSync(root, { recursive: true });
	fs.writeFileSync(path.join(root, "package.json"), `${JSON.stringify({ name: "@marktrue/dsh-mobile-remote" })}\n`);
	const policyFile = path.join(dir, "build-policy.json");
	fs.writeFileSync(policyFile, serializeBuildPolicy(buildPolicySeed({ intents: [] })));
	const stateFile = writeFakeState(dir, { npm: { versions: [], metadata: {}, distTags: {}, versionTimes: {} } });
	const missing = spawnSync(process.execPath, [
		CLI, "--root", root, "--policy", policyFile, "--tag", TAG,
		"--adapters", FAKE_ADAPTERS, "--json",
	], { encoding: "utf8", env: { ...process.env, DSH_RELEASE_FAKE_STATE: stateFile } });
	assert.equal(missing.status, 1);
	assert.equal(JSON.parse(missing.stdout).conclusion, "manual");
	assert.ok(JSON.parse(missing.stdout).reasons.some((item) => item.code === "release-intent-missing"));
});
