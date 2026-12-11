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

function makeRecheckFixture(t, { status = "unknown", versions = [], carrierIntegrity = CARRIER_INTEGRITY, versionTimes = {}, timeError = null } = {}) {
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

test("recheck: never accepted (time readable, no version entry) → failed; accepted-not-visible → inconclusive", (t) => {
	const neverAccepted = makeRecheckFixture(t, {
		versions: [],
		versionTimes: { created: "2026-01-01T00:00:00.000Z" },
	});
	const failed = run(neverAccepted, ["--write"]);
	assert.equal(failed.status, 0, failed.stdout + failed.stderr);
	assert.equal(JSON.parse(failed.stdout).conclusion, "failed");
	assert.equal(readPolicy(neverAccepted).intents.at(-1).status, "failed");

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

	const mismatch = makeRecheckFixture(t, {
		versions: [PLUGIN_VERSION, CARRIER_VERSION],
		carrierIntegrity: fixtureIntegrity("other"),
		versionTimes: { [CARRIER_VERSION]: "2026-12-10T15:12:00.000Z" },
	});
	const mismatched = run(mismatch, ["--write"]);
	assert.equal(mismatched.status, 0, mismatched.stdout + mismatched.stderr);
	const parsed = JSON.parse(mismatched.stdout);
	assert.equal(parsed.conclusion, "failed");
	assert.ok(parsed.reasons.some((item) => item.code === "carrier-integrity-mismatch"));
	assert.equal(readPolicy(mismatch).intents.at(-1).status, "failed");
});

test("recheck: only unknown intents are rechecked; missing intent fails closed", (t) => {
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
