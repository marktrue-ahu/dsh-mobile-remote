// `tools/release-gate.mjs` CI 门禁测试（issue #43 / 设计稿 §5.2、§6、§11.2）。
//
// 夹具仓库 + 假 npm 适配器：覆盖已发布状态判定顺序、build 前沿、A/B 排队、
// 部分恢复、旧 tag 重跑、app/latest 决策、release intent 与 unknown 阻断。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
	FAKE_ADAPTERS,
	HISTORICAL_CARRIERS,
	PACKAGE_NAME,
	buildPolicySeed,
	fixtureIntegrity,
	writeFakeState,
} from "./helpers/release-fixtures.mjs";
import { createAdapters } from "./helpers/fake-release-adapters.mjs";
import { gatePrepare } from "../tools/release-gate.mjs";
import { pluginContentDigest } from "../lib/plugin-content-digest.js";
import { serializeBuildPolicy } from "../tools/lib/release-policy.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(ROOT, "tools", "release-gate.mjs");
const RELEASE_CHECKS = path.join(ROOT, "dsh-mobile-app", "tools", "lib", "release-checks.mjs");

function makeGateFixture(t, {
	pluginVersion = "3.2.4-alpha.2",
	build = 33,
	carriers = [],
	pluginVisible = false,
	carrierVisible = false,
	distTags = { latest: "3.2.3-rc.1", alpha: "3.2.3-alpha.1", app: "3.2.3-rc.1-app" },
	intents = [],
	policy = null,
} = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-release-gate-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const root = path.join(dir, "repo");
	fs.mkdirSync(path.join(root, "dsh-mobile-app", "tools", "lib"), { recursive: true });
	fs.copyFileSync(RELEASE_CHECKS, path.join(root, "dsh-mobile-app", "tools", "lib", "release-checks.mjs"));
	const core = pluginVersion.split("-")[0];
	const packageJson = {
		name: PACKAGE_NAME,
		version: pluginVersion,
		optionalDependencies: { [`${PACKAGE_NAME}-app`]: `npm:${PACKAGE_NAME}@${pluginVersion}-app` },
	};
	fs.writeFileSync(path.join(root, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`);
	fs.writeFileSync(path.join(root, "dsh-mobile-app", "pubspec.yaml"), `name: dsh_mobile_app\nversion: ${core}+${build}\n`);

	const policySeed = policy ?? buildPolicySeed({ intents });
	const policyFile = path.join(dir, "build-policy.json");
	fs.writeFileSync(policyFile, serializeBuildPolicy(policySeed));

	// 已发布 carrier（历史 + 本次夹具追加；同 version 的夹具条目覆盖历史条目）。
	const carrierByVersion = new Map(HISTORICAL_CARRIERS.map((carrier) => [carrier.version, {
		version: carrier.version,
		appVersion: carrier.legacy ? null : `${carrier.version.slice(0, -4).split("-")[0]}+${carrier.appBuild}`,
		integrity: carrier.integrity,
	}]));
	for (const carrier of carriers) carrierByVersion.set(carrier.version, { ...carrier });
	const allCarriers = [...carrierByVersion.values()];
	const versions = allCarriers.map((carrier) => carrier.version);
	if (pluginVisible) versions.push(pluginVersion);
	if (carrierVisible && !versions.includes(`${pluginVersion}-app`)) versions.push(`${pluginVersion}-app`);
	const metadata = {};
	for (const carrier of allCarriers) {
		metadata[carrier.version] = {
			version: carrier.version,
			appVersion: carrier.appVersion ?? undefined,
			dist: { integrity: carrier.integrity },
			...(carrier.pluginContentSha256 ? { pluginContentSha256: carrier.pluginContentSha256 } : {}),
		};
	}
	const state = {
		releaseMeta: null,
		tags: [],
		tagFiles: {},
		remoteTags: {},
		npm: { versions, metadata, distTags, tarballs: {} },
	};
	const stateFile = writeFakeState(dir, state);
	const adapters = createAdapters({ env: { ...process.env, DSH_RELEASE_FAKE_STATE: stateFile } });
	return { dir, root, policyFile, stateFile, adapters, policy: policySeed };
}

function prepare(fixture, tag, extra = {}) {
	return gatePrepare({ adapters: fixture.adapters, root: fixture.root, tag, policy: fixture.policyFile, ...extra });
}

function codes(result) {
	return (result.reasons ?? []).map((item) => item.code);
}

// ── 已发布状态判定顺序 ─────────────────────────────────────────────────────────────

test("gate prepare: fresh publish requires build > watermark and > published frontier", async (t) => {
	const fixture = makeGateFixture(t);
	const result = await prepare(fixture, "v3.2.4-alpha.2");
	assert.equal(result.ok, true, JSON.stringify(result.reasons));
	assert.equal(result.state, "fresh");
	assert.equal(result.watermark, 32);
	assert.equal(result.frontier, 28);
	assert.equal(result.build, 33);
	assert.equal(result.appDecision, "move");
	assert.equal(result.latestDecision, "keep");
});

test("gate prepare: stale build below watermark/frontier rejected without publishing", async (t) => {
	const belowWatermark = makeGateFixture(t, { build: 32 });
	const result = await prepare(belowWatermark, "v3.2.4-alpha.2");
	assert.equal(result.ok, false);
	assert.ok(codes(result).includes("build-not-above-watermark"));

	const belowFrontier = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.10",
		carriers: [{ version: "3.2.4-alpha.9-app", appVersion: "3.2.4+34", integrity: fixtureIntegrity("frontier") }],
	});
	const frontierResult = await prepare(belowFrontier, "v3.2.4-alpha.10");
	// 本次 build 33 < 已发布前沿 34（B 先发布，A 后发布 → 过期拒绝）。
	assert.equal(frontierResult.ok, false);
	assert.ok(codes(frontierResult).includes("build-not-above-published-frontier"));
});

test("gate prepare: fully-published old tag rerun is idempotent read-only (no channel equality, no rollback)", async (t) => {
	// alpha.2 已发布后重跑 alpha.1：alpha 通道现在指向 alpha.2，app 也指向 alpha.2-app。
	const fixture = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.1",
		build: 33,
		carriers: [{ version: "3.2.4-alpha.1-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("alpha1") }],
		pluginVisible: true,
		carrierVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.2", app: "3.2.4-alpha.2-app" },
	});
	const result = await prepare(fixture, "v3.2.4-alpha.1");
	assert.equal(result.ok, true, JSON.stringify(result.reasons));
	assert.equal(result.state, "fully-published");
	// 完全发布的重跑：即使 build 不高于当前 frontier 也必须只读成功（build 校验被跳过）。
	assert.equal(result.appDecision, "keep");
	assert.equal(result.latestDecision, "keep");
});

test("gate prepare: partial carrier recovery excludes own carrier; newer published version rejects recovery", async (t) => {
	const own = { version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("own") };
	const partial = makeGateFixture(t, { carriers: [own], carrierVisible: true });
	const result = await prepare(partial, "v3.2.4-alpha.2");
	assert.equal(result.ok, true, JSON.stringify(result.reasons));
	assert.equal(result.state, "partial-carrier");
	assert.equal(result.partialOwnCarrierBuild, 33);
	assert.equal(result.frontier, 28, "前沿必须排除自身 carrier");

	const expired = makeGateFixture(t, {
		carriers: [own, { version: "3.2.4-alpha.3-app", appVersion: "3.2.4+34", integrity: fixtureIntegrity("newer") }],
		carrierVisible: true,
	});
	const expiredResult = await prepare(expired, "v3.2.4-alpha.2");
	assert.equal(expiredResult.ok, false);
	assert.ok(codes(expiredResult).includes("build-not-above-published-frontier"));
});

test("gate prepare: plugin visible without carrier is inconsistent and fails closed", async (t) => {
	const fixture = makeGateFixture(t, { pluginVisible: true });
	const result = await prepare(fixture, "v3.2.4-alpha.2");
	assert.equal(result.ok, false);
	assert.ok(codes(result).includes("publish-state-inconsistent"));
});

// ── 分支 / tag 身份 ────────────────────────────────────────────────────────────────

test("gate prepare: tag/version/core mismatches and unsupported prerelease channels fail", async (t) => {
	const tagMismatch = makeGateFixture(t, { pluginVersion: "3.2.4-alpha.3" });
	const mismatch = await prepare(tagMismatch, "v3.2.4-alpha.2");
	assert.equal(mismatch.ok, false);
	assert.ok(codes(mismatch).includes("tag-version-mismatch"));

	const beta = makeGateFixture(t, { pluginVersion: "3.2.4-beta.1" });
	const betaResult = await prepare(beta, "v3.2.4-beta.1");
	assert.equal(betaResult.ok, false);
	assert.ok(codes(betaResult).includes("tag-kind-unsupported"));

	const fixture = makeGateFixture(t);
	fs.writeFileSync(path.join(fixture.root, "dsh-mobile-app", "pubspec.yaml"), "name: dsh_mobile_app\nversion: 3.2.5+33\n");
	const coreMismatch = await prepare(fixture, "v3.2.4-alpha.2");
	assert.equal(coreMismatch.ok, false);
	assert.ok(codes(coreMismatch).includes("app-core-mismatch"));
});

test("gate prepare: legacy tag never becomes a new release", async (t) => {
	const pollutedPolicy = buildPolicySeed();
	pollutedPolicy.legacyTags = [...pollutedPolicy.legacyTags, "v3.2.4-alpha.2"];
	const fresh = makeGateFixture(t, { policy: pollutedPolicy });
	const result = await prepare(fresh, "v3.2.4-alpha.2");
	assert.equal(result.ok, false);
	assert.ok(codes(result).includes("tag-in-legacy-whitelist"));

	// 已发布历史 tag 的重跑是只读幂等（legacy 白名单不阻断），参见 fully-published 用例。
	const published = makeGateFixture(t, {
		pluginVersion: "3.2.1-alpha.1",
		build: 24,
		pluginVisible: true,
	});
	const rerun = await prepare(published, "v3.2.1-alpha.1");
	assert.equal(rerun.ok, true, JSON.stringify(rerun.reasons));
	assert.equal(rerun.state, "fully-published");
});

// ── app / latest 指针 ──────────────────────────────────────────────────────────────

test("gate prepare: app pointer compares paired plugin versions (alpha.10 vs alpha.9, rc vs alpha)", async (t) => {
	const forward = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.10",
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.9", app: "3.2.4-alpha.9-app" },
	});
	const result = await prepare(forward, "v3.2.4-alpha.10");
	assert.equal(result.ok, true, JSON.stringify(result.reasons));
	assert.equal(result.appDecision, "move");

	const backward = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.9",
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.10", app: "3.2.4-alpha.10-app" },
	});
	const keep = await prepare(backward, "v3.2.4-alpha.9");
	assert.equal(keep.ok, true, JSON.stringify(keep.reasons));
	assert.equal(keep.appDecision, "keep");

	const rcVsAlpha = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.2",
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.1", app: "3.2.3-rc.1-app" },
	});
	const rcKeep = await prepare(rcVsAlpha, "v3.2.4-alpha.2");
	assert.equal(rcKeep.appDecision, "move", "更高 core 的 alpha 可以前进 app");

	const manual = makeGateFixture(t, {
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.3-alpha.1", app: "not-a-carrier" },
	});
	const manualResult = await prepare(manual, "v3.2.4-alpha.2");
	assert.equal(manualResult.ok, false);
	assert.ok(codes(manualResult).includes("app-pointer-manual-recovery"));
});

test("gate prepare: prerelease never advances latest; stable only forward", async (t) => {
	const prerelease = makeGateFixture(t);
	const alpha = await prepare(prerelease, "v3.2.4-alpha.2");
	assert.equal(alpha.latestDecision, "keep");

	const stable = makeGateFixture(t, {
		pluginVersion: "3.2.3",
		build: 33,
		distTags: { latest: "3.2.3-rc.1", rc: "3.2.3-rc.1", app: "3.2.3-rc.1-app" },
	});
	const stableResult = await prepare(stable, "v3.2.3");
	assert.equal(stableResult.ok, true, JSON.stringify(stableResult.reasons));
	assert.equal(stableResult.latestDecision, "move", "首个 stable 可以前进 latest");

	const olderStable = makeGateFixture(t, {
		pluginVersion: "3.2.3",
		build: 33,
		distTags: { latest: "3.2.4", rc: "3.2.3-rc.1", app: "3.2.4-app" },
	});
	const older = await prepare(olderStable, "v3.2.3");
	assert.equal(older.ok, true, JSON.stringify(older.reasons));
	assert.equal(older.latestDecision, "keep", "旧 stable 不得回退 latest");
});

// ── 发布意图 / unknown ─────────────────────────────────────────────────────────────

test("gate prepare: unknown/unclosed intent blocks publish; same tag submitted allows resume", async (t) => {
	const unknownIntent = {
		tag: "v3.2.4-alpha.1", pluginVersion: "3.2.4-alpha.1", carrierVersion: "3.2.4-alpha.1-app", build: 33, status: "unknown",
	};
	const blocked = makeGateFixture(t, { intents: [unknownIntent] });
	const blockedResult = await prepare(blocked, "v3.2.4-alpha.2");
	assert.equal(blockedResult.ok, false);
	assert.ok(codes(blockedResult).includes("release-intent-unknown"));
	const sameTagFixture = makeGateFixture(t, { pluginVersion: "3.2.4-alpha.1", intents: [unknownIntent] });
	const sameTag = await prepare(sameTagFixture, "v3.2.4-alpha.1");
	assert.equal(sameTag.ok, false, "unknown 必须先人工恢复，连同一 tag 重跑也阻断");
	assert.ok(codes(sameTag).includes("release-intent-unknown"));

	// 已完全发布的旧 tag 只读重跑不受其它 unknown 意图影响（阻断的是后续发布/通道移动）。
	const publishedRerun = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.1",
		carriers: [{ version: "3.2.4-alpha.1-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("alpha1") }],
		pluginVisible: true,
		carrierVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.2", app: "3.2.4-alpha.2-app" },
		intents: [unknownIntent],
	});
	const readOnly = await prepare(publishedRerun, "v3.2.4-alpha.1");
	assert.equal(readOnly.ok, true, JSON.stringify(readOnly.reasons));
	assert.equal(readOnly.state, "fully-published");

	const submitted = makeGateFixture(t, {
		intents: [{ ...unknownIntent, tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app", status: "submitted" }],
	});
	const resume = await prepare(submitted, "v3.2.4-alpha.2");
	assert.equal(resume.ok, true, JSON.stringify(resume.reasons));

	const otherTag = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.3",
		build: 34,
		intents: [{ ...unknownIntent, tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app", status: "submitted" }],
	});
	const otherTagResult = await prepare(otherTag, "v3.2.4-alpha.3");
	assert.equal(otherTagResult.ok, false);
	assert.ok(codes(otherTagResult).includes("release-intent-open"));
});

test("delayed visibility: submitted intent lets the same tag resume; after visibility appears it is fully-published read-only", async (t) => {
	const intent = {
		tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app", build: 33, status: "submitted",
	};
	// 发布请求已提交但 npm 尚未可见：同 tag 恢复允许，其它 tag 被阻断。
	const delayed = makeGateFixture(t, { intents: [intent] });
	const resume = await prepare(delayed, "v3.2.4-alpha.2");
	assert.equal(resume.ok, true, JSON.stringify(resume.reasons));
	assert.equal(resume.state, "fresh");

	// 迟到可见：下一次运行看到 plugin+carrier，进入 fully-published 只读幂等。
	const visible = makeGateFixture(t, {
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("late") }],
		pluginVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.1", app: "3.2.4-alpha.2-app" },
		intents: [intent],
	});
	const late = await prepare(visible, "v3.2.4-alpha.2");
	assert.equal(late.ok, true, JSON.stringify(late.reasons));
	assert.equal(late.state, "fully-published");
});

// ── record / mark intent + verify CLI ─────────────────────────────────────────────

test("release-gate CLI: record-intent writes submitted intent idempotently, mark-intent closes unknown", (t) => {
	const fixture = makeGateFixture(t);
	const env = { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile };
	const args = [
		CLI, "record-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--build", "33",
		"--integrity", `sha512-${"A".repeat(86)}==`, "--json",
	];
	const first = spawnSync(process.execPath, args, { encoding: "utf8", env });
	assert.equal(first.status, 0, first.stderr);
	const firstResult = JSON.parse(first.stdout);
	assert.equal(firstResult.changed, true);
	assert.equal(firstResult.intent.status, "submitted");
	const policy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	assert.equal(policy.intents.length, 1);
	assert.equal(policy.intents[0].status, "submitted");

	const second = spawnSync(process.execPath, args, { encoding: "utf8", env });
	assert.equal(second.status, 0, second.stderr);
	assert.equal(JSON.parse(second.stdout).changed, false, "同一意图必须幂等");

	// 重跑/部分恢复时重建产物字节可能不同：--resume 必须允许同一会话继续，而不是误报冲突。
	const resumed = spawnSync(process.execPath, [
		CLI, "record-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--build", "33",
		"--integrity", `sha512-${"B".repeat(86)}==`, "--resume", "--json",
	], { encoding: "utf8", env });
	assert.equal(resumed.status, 0, resumed.stderr);
	const resumedResult = JSON.parse(resumed.stdout);
	assert.equal(resumedResult.changed, false);
	assert.equal(resumedResult.resumed, true);

	const marked = spawnSync(process.execPath, [
		CLI, "mark-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--status", "unknown", "--note", "visibility timeout", "--json",
	], { encoding: "utf8", env });
	assert.equal(marked.status, 0, marked.stderr);
	const markedPolicy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	assert.equal(markedPolicy.intents.at(-1).status, "unknown");

	// published 时以 registry 实际 integrity 为准（覆盖本地重建字节差异）。
	const publishedIntegrity = `sha512-${"C".repeat(86)}==`;
	const published = spawnSync(process.execPath, [
		CLI, "mark-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--status", "published",
		"--integrity", publishedIntegrity, "--json",
	], { encoding: "utf8", env });
	assert.equal(published.status, 0, published.stderr);
	const publishedPolicy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	assert.equal(publishedPolicy.intents.at(-1).status, "published");
	assert.equal(publishedPolicy.intents.at(-1).integrity, publishedIntegrity);
});

test("release-gate CLI: verify-tags verifies no rollback and channel/latest invariants", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-verify-tags-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name: PACKAGE_NAME, version: "3.2.4-alpha.1" })}\n`);
	const state = { npm: { versions: [], metadata: {}, distTags: { alpha: "3.2.4-alpha.1", app: "3.2.4-alpha.1-app", latest: "3.2.3-rc.1" } } };
	const stateFile = writeFakeState(dir, state);
	const env = { ...process.env, DSH_RELEASE_FAKE_STATE: stateFile };
	const args = [
		CLI, "verify-tags", "--root", dir, "--adapters", FAKE_ADAPTERS, "--json",
		"--state", "fresh", "--plugin-tag", "alpha", "--plugin-version", "3.2.4-alpha.1",
		"--carrier-version", "3.2.4-alpha.1-app", "--app-decision", "move",
		"--latest-decision", "keep", "--latest-before", "3.2.3-rc.1",
	];
	const ok = spawnSync(process.execPath, args, { encoding: "utf8", env });
	assert.equal(ok.status, 0, ok.stderr);
	assert.equal(JSON.parse(ok.stdout).ok, true);

	state.npm.distTags.latest = "3.2.4-alpha.1"; // 预发布移动 latest → 失败
	const badStateFile = writeFakeState(dir, state);
	const bad = spawnSync(process.execPath, args, { encoding: "utf8", env: { ...env, DSH_RELEASE_FAKE_STATE: badStateFile } });
	assert.equal(bad.status, 1);
	assert.ok(JSON.parse(bad.stdout).reasons.some((item) => item.code === "latest-prerelease-moved"));
});


// ── 复审补充（task-17）──────────────────────────────────────────────────────────────

function runGateCli(args, env) {
	return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env });
}

test("gate prepare: alpha channel anti-rollback — candidate older than current channel uses staging tag", async (t) => {
	// 新发布：channel alpha 已指向更高的 alpha.3（异常/历史组合），候选 alpha.2 不得把 channel 回退。
	const fresh = makeGateFixture(t, {
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.3", app: "3.2.3-rc.1-app" },
	});
	const freshResult = await prepare(fresh, "v3.2.4-alpha.2");
	assert.equal(freshResult.ok, true, JSON.stringify(freshResult.reasons));
	assert.equal(freshResult.channelDecision, "staging");

	// 部分恢复：自身 carrier 已发布、插件未发布，channel 仍指向更高 alpha.3 → staging（不移动 channel）。
	const partial = makeGateFixture(t, {
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("own-alpha2") }],
		carrierVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.3", app: "3.2.4-alpha.3-app" },
	});
	const partialResult = await prepare(partial, "v3.2.4-alpha.2");
	assert.equal(partialResult.ok, true, JSON.stringify(partialResult.reasons));
	assert.equal(partialResult.state, "partial-carrier");
	assert.equal(partialResult.channelDecision, "staging");

	// CLI 输出 GITHUB_ENV：staging 时必须用 <channel>-staging 发布插件且 channel 决策可读。
	const envFile = path.join(fresh.dir, "github-env");
	const cli = runGateCli([
		"prepare", "--root", fresh.root, "--tag", "v3.2.4-alpha.2",
		"--policy", fresh.policyFile, "--adapters", FAKE_ADAPTERS,
		"--github-env", envFile, "--json",
	], { ...process.env, DSH_RELEASE_FAKE_STATE: fresh.stateFile });
	assert.equal(cli.status, 0, cli.stderr);
	const envText = fs.readFileSync(envFile, "utf8");
	assert.match(envText, /^CHANNEL_DECISION=staging$/m);
	assert.match(envText, /^PLUGIN_PUBLISH_TAG=alpha-staging$/m);
	assert.match(envText, /^PLUGIN_STAGING_TAG=alpha-staging$/m);
});

test("verify-tags CLI: channel staging accepts unchanged channel and rejects a moved channel", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-verify-channel-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name: PACKAGE_NAME, version: "3.2.4-alpha.2" })}\n`);
	const state = {
		npm: {
			versions: [],
			metadata: {},
			distTags: { alpha: "3.2.4-alpha.3", app: "3.2.4-alpha.3-app", latest: "3.2.3-rc.1" },
		},
	};
	const stateFile = writeFakeState(dir, state);
	const env = { ...process.env, DSH_RELEASE_FAKE_STATE: stateFile };
	const args = [
		"verify-tags", "--root", dir, "--adapters", FAKE_ADAPTERS, "--json",
		"--state", "partial-carrier", "--plugin-tag", "alpha", "--plugin-version", "3.2.4-alpha.2",
		"--carrier-version", "3.2.4-alpha.2-app", "--channel-decision", "staging", "--channel-before", "3.2.4-alpha.3",
		"--app-decision", "keep", "--app-before", "3.2.4-alpha.3-app",
		"--latest-decision", "keep", "--latest-before", "3.2.3-rc.1",
	];
	const ok = runGateCli(args, env);
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
	assert.equal(JSON.parse(ok.stdout).ok, true);

	state.npm.distTags.alpha = "3.2.4-alpha.2"; // channel 被回退 → 必须失败
	const movedFile = writeFakeState(dir, state);
	const moved = runGateCli(args, { ...env, DSH_RELEASE_FAKE_STATE: movedFile });
	assert.equal(moved.status, 1);
	assert.ok(JSON.parse(moved.stdout).reasons.some((item) => item.code === "channel-not-preserved"));
});

test("gate prepare: fully-published rerun reports leftover submitted/unknown intent (m7) without failing read-only", async (t) => {
	for (const status of ["submitted", "unknown"]) {
		const fixture = makeGateFixture(t, {
			pluginVersion: "3.2.4-alpha.1",
			carriers: [{ version: "3.2.4-alpha.1-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("leftover") }],
			pluginVisible: true,
			carrierVisible: true,
			distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.2", app: "3.2.4-alpha.2-app" },
			intents: [{
				tag: "v3.2.4-alpha.1", pluginVersion: "3.2.4-alpha.1", carrierVersion: "3.2.4-alpha.1-app", build: 33, status,
			}],
		});
		const result = await prepare(fixture, "v3.2.4-alpha.1");
		assert.equal(result.ok, true, JSON.stringify(result.reasons));
		assert.equal(result.state, "fully-published");
		assert.equal(result.leftoverIntent?.status, status);
	}
});

test("release-gate CLI: verify-package asserts BUILD vs manifest.app.version and carrier identity (m8)", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-verify-package-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const dist = path.join(dir, "dist");
	fs.mkdirSync(dist, { recursive: true });
	const manifest = {
		schema: 1,
		app: { version: "3.2.4+33", file: "DSH-Remote-v3.2.4.apk" },
		plugin: { version: "3.2.4-alpha.2" },
	};
	const carrier = { schema: 1, name: PACKAGE_NAME, version: "3.2.4-alpha.2-app", manifest };
	fs.writeFileSync(path.join(dist, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	fs.writeFileSync(path.join(dist, "app-carrier.json"), `${JSON.stringify(carrier, null, 2)}\n`);
	const args = [
		"verify-package", "--root", dir, "--dist", dist, "--json",
		"--plugin-version", "3.2.4-alpha.2", "--carrier-version", "3.2.4-alpha.2-app", "--build", "33",
	];
	const ok = runGateCli(args, process.env);
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
	assert.equal(JSON.parse(ok.stdout).ok, true);

	const badBuild = runGateCli([...args.slice(0, -1), "34"], process.env);
	assert.equal(badBuild.status, 1);
	assert.ok(JSON.parse(badBuild.stdout).reasons.some((item) => item.code === "build-manifest-mismatch"));

	const wrongVersion = runGateCli([
		"verify-package", "--root", dir, "--dist", dist, "--json",
		"--plugin-version", "3.2.4-alpha.3", "--carrier-version", "3.2.4-alpha.3-app", "--build", "33",
	], process.env);
	assert.equal(wrongVersion.status, 1);
	assert.ok(JSON.parse(wrongVersion.stdout).reasons.some((item) => item.code === "plugin-version-mismatch"));
});

test("release-gate CLI: mark-intent for a tag without existing intent fails closed (m6)", (t) => {
	const fixture = makeGateFixture(t);
	const env = { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile };
	const result = runGateCli([
		"mark-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.9", "--status", "published", "--json",
	], env);
	assert.equal(result.status, 1);
	assert.ok(JSON.parse(result.stdout).reasons.some((item) => item.code === "release-intent-missing"));
});

// ── issue #219：半发布状态 / 显式 resume_unknown / 状态矩阵 ─────────────────────────────

test("release-gate CLI: carrier-published half state resumes and closes without reverting the ledger", async (t) => {
	const intent = {
		tag: "v3.2.4-alpha.2",
		pluginVersion: "3.2.4-alpha.2",
		carrierVersion: "3.2.4-alpha.2-app",
		build: 33,
		integrity: `sha512-${"A".repeat(86)}==`,
		status: "carrier-published",
	};
	const fixture = makeGateFixture(t, { intents: [intent] });
	const env = { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile };
	const before = fs.readFileSync(fixture.policyFile, "utf8");

	// 载体已发布、插件未发布：同一 tag 的 prepare 直接续跑（不再需要 revert 台账后重来）。
	const prepared = await prepare(fixture, "v3.2.4-alpha.2");
	assert.equal(prepared.ok, true, JSON.stringify(prepared.reasons));
	assert.equal(prepared.state, "fresh");

	// 重建产物字节不同也允许续跑：--resume 命中同一半发布会话，不改写台账。
	const resumed = runGateCli([
		"record-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--build", "33",
		"--integrity", `sha512-${"B".repeat(86)}==`, "--resume", "--json",
	], env);
	assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
	const resumedResult = JSON.parse(resumed.stdout);
	assert.equal(resumedResult.ok, true);
	assert.equal(resumedResult.resumed, true);
	assert.equal(resumedResult.changed, false);
	assert.equal(fs.readFileSync(fixture.policyFile, "utf8"), before, "续跑不得改写既有半发布意图");

	// 插件发布成功后可收敛为 published（carrier-published → published）。
	const registryIntegrity = `sha512-${"C".repeat(86)}==`;
	const published = runGateCli([
		"mark-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--status", "published",
		"--integrity", registryIntegrity, "--json",
	], env);
	assert.equal(published.status, 0, published.stdout + published.stderr);
	const policy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	assert.equal(policy.intents.at(-1).status, "published");
	assert.equal(policy.intents.at(-1).integrity, registryIntegrity);

	// 终态不可再迁移。
	const backwards = runGateCli([
		"mark-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--status", "failed", "--json",
	], env);
	assert.equal(backwards.status, 1);
	assert.ok(JSON.parse(backwards.stdout).reasons.some((item) => item.code === "release-intent-transition-invalid"));
});

test("release-gate CLI: carrier-published may fail with a reason and stays resumable until then", (t) => {
	const intent = {
		tag: "v3.2.4-alpha.2",
		pluginVersion: "3.2.4-alpha.2",
		carrierVersion: "3.2.4-alpha.2-app",
		build: 33,
		status: "carrier-published",
	};
	const fixture = makeGateFixture(t, { intents: [intent] });
	const env = { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile };
	const failed = runGateCli([
		"mark-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--status", "failed", "--note", "plugin rejected after carrier published", "--json",
	], env);
	assert.equal(failed.status, 0, failed.stdout + failed.stderr);
	const policy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	assert.equal(policy.intents.at(-1).status, "failed");
});

test("gate prepare: resume_unknown requires a reason and only unlocks the explicit same tag", async (t) => {
	const unknownIntent = {
		tag: "v3.2.4-alpha.2",
		pluginVersion: "3.2.4-alpha.2",
		carrierVersion: "3.2.4-alpha.2-app",
		build: 33,
		status: "unknown",
	};
	const fixture = makeGateFixture(t, { intents: [unknownIntent] });

	// 默认（未授权）unknown 连同一 tag 也阻断。
	const blocked = await prepare(fixture, "v3.2.4-alpha.2");
	assert.equal(blocked.ok, false);
	assert.ok(codes(blocked).includes("release-intent-unknown"));

	// 授权但缺理由 → fail-closed。
	const noReason = await prepare(fixture, "v3.2.4-alpha.2", { resumeUnknown: true });
	assert.equal(noReason.ok, false);
	assert.ok(codes(noReason).includes("release-resume-reason-required"));

	// 显式授权 + 理由：同一 tag 续跑。
	const allowed = await prepare(fixture, "v3.2.4-alpha.2", {
		resumeUnknown: true,
		resumeReason: "#219 v3.4.1 carrier 迟到可见复核",
	});
	assert.equal(allowed.ok, true, JSON.stringify(allowed.reasons));
	assert.equal(allowed.resumeUnknown, true);
	assert.match(allowed.resumeReason, /#219/);

	// resume 不得放行其它 tag 的 unknown。
	const otherTag = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.3",
		build: 34,
		intents: [unknownIntent],
	});
	const other = await prepare(otherTag, "v3.2.4-alpha.3", { resumeUnknown: true, resumeReason: "test" });
	assert.equal(other.ok, false);
	assert.ok(codes(other).includes("release-intent-unknown"));

	// CLI：--resume-unknown/--resume-reason 写入 GITHUB_ENV，供 workflow 审计。
	const envFile = path.join(fixture.dir, "github-env-resume");
	const cli = runGateCli([
		"prepare", "--root", fixture.root, "--tag", "v3.2.4-alpha.2",
		"--policy", fixture.policyFile, "--adapters", FAKE_ADAPTERS,
		"--resume-unknown", "--resume-reason", "#219 恢复", "--github-env", envFile, "--json",
	], { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile });
	assert.equal(cli.status, 0, cli.stdout + cli.stderr);
	const envText = fs.readFileSync(envFile, "utf8");
	assert.match(envText, /^RESUME_UNKNOWN=1$/m);
	assert.match(envText, /^RESUME_REASON=#219 恢复$/m);
});


// ── issue #219 复审 P1：publishing / verify-carrier / fully-visible 恢复 / 受信工具 ─────────

test("gate prepare: publishing attempt marker blocks auto-resume; explicit resume unlocks", async (t) => {
	const publishingIntent = {
		tag: "v3.2.4-alpha.2",
		pluginVersion: "3.2.4-alpha.2",
		carrierVersion: "3.2.4-alpha.2-app",
		build: 33,
		integrity: fixtureIntegrity("publishing"),
		status: "publishing",
	};
	const fixture = makeGateFixture(t, { intents: [publishingIntent] });

	// 请求已发出、结果未确认：同 tag 也不得自动 resume 重发。
	const blocked = await prepare(fixture, "v3.2.4-alpha.2");
	assert.equal(blocked.ok, false);
	assert.ok(codes(blocked).includes("release-intent-publishing"));

	// 显式授权 + 理由才放行。
	const allowed = await prepare(fixture, "v3.2.4-alpha.2", { resumeUnknown: true, resumeReason: "#219 中断恢复" });
	assert.equal(allowed.ok, true, JSON.stringify(allowed.reasons));
});

test("release-gate CLI: verify-carrier requires appVersion + pluginContentSha256 + intent integrity to match", (t) => {
	const expectedIntegrity = fixtureIntegrity("carrier-identity");
	const expectedContent = "a".repeat(64);
	const makeFixture = (carrierOverrides = {}) => makeGateFixture(t, {
		carriers: [{
			version: "3.2.4-alpha.2-app",
			appVersion: "3.2.4+33",
			integrity: expectedIntegrity,
			pluginContentSha256: expectedContent,
			...carrierOverrides,
		}],
		carrierVisible: true,
		intents: [{
			tag: "v3.2.4-alpha.2",
			pluginVersion: "3.2.4-alpha.2",
			carrierVersion: "3.2.4-alpha.2-app",
			build: 33,
			integrity: expectedIntegrity,
			status: "carrier-published",
		}],
	});
	const runVerify = (fixture) => runGateCli([
		"verify-release-identity", "--root", fixture.root, "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--adapters", FAKE_ADAPTERS,
		"--plugin-content-sha256", expectedContent, "--json",
	], { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile });

	const ok = runVerify(makeFixture());
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
	assert.equal(JSON.parse(ok.stdout).ok, true);

	const badApp = runVerify(makeFixture({ appVersion: "3.2.4+34" }));
	assert.equal(badApp.status, 1);
	assert.ok(JSON.parse(badApp.stdout).reasons.some((item) => item.code === "carrier-app-version-mismatch"));

	const badContent = runVerify(makeFixture({ pluginContentSha256: "b".repeat(64) }));
	assert.equal(badContent.status, 1);
	assert.ok(JSON.parse(badContent.stdout).reasons.some((item) => item.code === "carrier-plugin-content-mismatch"));

	const badIntegrity = runVerify(makeFixture({ integrity: fixtureIntegrity("other-carrier") }));
	assert.equal(badIntegrity.status, 1);
	assert.ok(JSON.parse(badIntegrity.stdout).reasons.some((item) => item.code === "carrier-integrity-mismatch"));

	// intent 缺少 integrity → fail-closed（不能在没有期望 identity 时恢复半发布）。
	const noIntegrity = makeGateFixture(t, {
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: expectedIntegrity, pluginContentSha256: expectedContent }],
		carrierVisible: true,
		intents: [{ tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app", build: 33, status: "carrier-published" }],
	});
	const missing = runVerify(noIntegrity);
	assert.equal(missing.status, 1);
	assert.ok(JSON.parse(missing.stdout).reasons.some((item) => item.code === "release-intent-integrity-missing"));
});

test("gate prepare: fully-visible with open intent is an unfinished session that can recover dist-tags", async (t) => {
	const fixture = makeGateFixture(t, {
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("recover"), pluginContentSha256: "c".repeat(64) }],
		pluginVisible: true,
		carrierVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.1", app: "3.2.4-alpha.1-app" },
		intents: [{
			tag: "v3.2.4-alpha.2",
			pluginVersion: "3.2.4-alpha.2",
			carrierVersion: "3.2.4-alpha.2-app",
			build: 33,
			integrity: fixtureIntegrity("recover"),
			status: "carrier-published",
		}],
	});
	const result = await prepare(fixture, "v3.2.4-alpha.2");
	assert.equal(result.ok, true, JSON.stringify(result.reasons));
	assert.equal(result.state, "fully-published");
	assert.equal(result.unfinishedSession, true);
	assert.equal(result.recovery, true);
	assert.equal(result.appDecision, "move", "未完成会话必须补 app 指针");
	assert.equal(result.channelDecision, "move", "未完成会话必须补 channel 指针");

	// 恢复模式校验 dist-tags：channel 未移动必须失败，移动后通过（只补标签，不重发）。
	const envFile = path.join(fixture.dir, "github-env-recovery");
	const cli = runGateCli([
		"prepare", "--root", fixture.root, "--tag", "v3.2.4-alpha.2",
		"--policy", fixture.policyFile, "--adapters", FAKE_ADAPTERS,
		"--github-env", envFile, "--json",
	], { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile });
	assert.equal(cli.status, 0, cli.stdout + cli.stderr);
	const envText = fs.readFileSync(envFile, "utf8");
	assert.match(envText, /^RECOVERY=1$/m);
	assert.match(envText, /^UNFINISHED_INTENT_STATUS=carrier-published$/m);

	const verifyTags = (stateFile, extra = []) => runGateCli([
		"verify-tags", "--root", fixture.root, "--adapters", FAKE_ADAPTERS,
		"--state", "fully-published", "--plugin-tag", "alpha",
		"--plugin-version", "3.2.4-alpha.2", "--carrier-version", "3.2.4-alpha.2-app",
		"--app-decision", "move", "--app-before", "3.2.4-alpha.1-app",
		"--latest-decision", "keep", "--latest-before", "3.2.3-rc.1",
		"--channel-decision", "move", "--channel-before", "3.2.4-alpha.1", "--json", ...extra,
	], { ...process.env, DSH_RELEASE_FAKE_STATE: stateFile });

	const notMoved = verifyTags(fixture.stateFile, ["--recovery"]);
	assert.equal(notMoved.status, 1, "恢复模式必须校验 channel 已前移");
	assert.ok(JSON.parse(notMoved.stdout).reasons.some((item) => item.code === "channel-tag-mismatch"));

	const movedState = JSON.parse(fs.readFileSync(fixture.stateFile, "utf8"));
	movedState.npm.distTags.alpha = "3.2.4-alpha.2";
	movedState.npm.distTags.app = "3.2.4-alpha.2-app";
	const movedFile = writeFakeState(fixture.dir, movedState);
	const moved = verifyTags(movedFile, ["--recovery"]);
	assert.equal(moved.status, 0, moved.stdout + moved.stderr);
});

test("trusted tooling: a stale source tree's release-gate is not used when --root points at it", (t) => {
	const fixture = makeGateFixture(t);
	// 模拟旧 tag：源码树里的 release-gate 是旧实现（被调用即失败并留下标记）。
	const marker = path.join(fixture.dir, "source-tool-invoked");
	const stub = path.join(fixture.root, "tools", "release-gate.mjs");
	fs.mkdirSync(path.dirname(stub), { recursive: true });
	fs.writeFileSync(stub, `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "invoked");\nprocess.exit(97);\n`);
	const envFile = path.join(fixture.dir, "github-env-trusted");
	const trusted = runGateCli([
		"prepare", "--root", fixture.root, "--tag", "v3.2.4-alpha.2",
		"--policy", fixture.policyFile, "--adapters", FAKE_ADAPTERS,
		"--github-env", envFile, "--json",
	], { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile });
	assert.equal(trusted.status, 0, trusted.stdout + trusted.stderr);
	assert.equal(fs.existsSync(marker), false, "必须由受信工具执行，而不是源码树内的旧工具");
});


test("release-gate CLI: verify-readonly on fully-visible unfinished session emits recovery instructions", (t) => {
	const fixture = makeGateFixture(t, {
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("vro"), pluginContentSha256: "d".repeat(64) }],
		pluginVisible: true,
		carrierVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.2", app: "3.2.4-alpha.2-app" },
		intents: [{
			tag: "v3.2.4-alpha.2",
			pluginVersion: "3.2.4-alpha.2",
			carrierVersion: "3.2.4-alpha.2-app",
			build: 33,
			integrity: fixtureIntegrity("vro"),
			status: "carrier-published",
		}],
	});
	const result = runGateCli([
		"verify-readonly", "--root", fixture.root, "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--plugin-version", "3.2.4-alpha.2",
		"--carrier-version", "3.2.4-alpha.2-app", "--adapters", FAKE_ADAPTERS, "--json",
	], { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile });
	assert.equal(result.status, 0, result.stdout + result.stderr);
	const parsed = JSON.parse(result.stdout);
	assert.equal(parsed.needsRecovery, true);
	assert.equal(parsed.openIntentStatus, "carrier-published");
	assert.match(parsed.recoveryHint, /不要重发/);
});


// ── issue #219 复审（本轮）：全局阻断 / attempt 阶段 / 插件身份 / env 跨步骤 ─────────────

function addPluginArtifact(t, fixture, { contentDigest, integrity = `sha512-${"E".repeat(86)}==` }) {
	const state = JSON.parse(fs.readFileSync(fixture.stateFile, "utf8"));
	state.npm.metadata = state.npm.metadata ?? {};
	state.npm.metadata["3.2.4-alpha.2"] = { version: "3.2.4-alpha.2", dist: { integrity } };
	state.npm.versions = [...new Set([...(state.npm.versions ?? []), "3.2.4-alpha.2"])];
	state.npm.tarballs = state.npm.tarballs ?? {};
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-plugin-tgz-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const pkgDir = path.join(dir, "package");
	fs.mkdirSync(path.join(pkgDir, "lib"), { recursive: true });
	fs.writeFileSync(path.join(pkgDir, "package.json"), `${JSON.stringify({ name: "@marktrue/dsh-mobile-remote", version: "3.2.4-alpha.2" })}\n`);
	fs.writeFileSync(path.join(pkgDir, "lib", "a.js"), `export default ${JSON.stringify(contentDigest)};\n`);
	const tgz = path.join(dir, "plugin.tgz");
	const tar = spawnSync("tar", ["-czf", tgz, "-C", dir, "package"], { encoding: "utf8" });
	assert.equal(tar.status, 0, tar.stderr);
	const actualDigest = pluginContentDigest(pkgDir);
	state.npm.tarballs["3.2.4-alpha.2"] = tgz;
	fs.writeFileSync(fixture.stateFile, `${JSON.stringify(state, null, 2)}\n`);
	return { tgz, actualDigest, integrity };
}

test("gate prepare: recovery writes fail closed when another tag has an unresolved intent", async (t) => {
	const own = {
		tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app", build: 33,
		integrity: fixtureIntegrity("own"), status: "carrier-published",
	};
	const other = {
		tag: "v3.2.4-alpha.3", pluginVersion: "3.2.4-alpha.3", carrierVersion: "3.2.4-alpha.3-app", build: 34,
		integrity: fixtureIntegrity("other"), status: "unknown",
	};
	const fixture = makeGateFixture(t, {
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: own.integrity, pluginContentSha256: "a".repeat(64) }],
		pluginVisible: true,
		carrierVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.1", app: "3.2.4-alpha.1-app" },
		intents: [own, other],
	});
	const policyBefore = fs.readFileSync(fixture.policyFile, "utf8");
	const stateBefore = fs.readFileSync(fixture.stateFile, "utf8");
	const result = await prepare(fixture, "v3.2.4-alpha.2");
	assert.equal(result.ok, false, "恢复不得绕过其它 tag 的未决意图");
	assert.ok(codes(result).includes("release-intent-global-block"));
	assert.ok(codes(result).includes("release-intent-unknown"));
	// 零写：prepare 只读，且失败后 workflow 不会进入 dist-tag/台账写入步骤。
	assert.equal(fs.readFileSync(fixture.policyFile, "utf8"), policyBefore);
	assert.equal(fs.readFileSync(fixture.stateFile, "utf8"), stateBefore);
});

test("gate prepare: plugin-phase publishing stays blocked after explicit resume until evidence resolves", async (t) => {
	const intent = {
		tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app", build: 33,
		integrity: fixtureIntegrity("phase"), status: "publishing", publishPhase: "plugin",
	};
	const fixture = makeGateFixture(t, {
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: intent.integrity, pluginContentSha256: "b".repeat(64) }],
		carrierVisible: true,
		intents: [intent],
	});
	// 普通重跑必须阻断（不得自动 publish）。
	const blocked = await prepare(fixture, "v3.2.4-alpha.2");
	assert.equal(blocked.ok, false);
	assert.ok(codes(blocked).includes("release-intent-publishing"));
	// 显式 resume 只解除 gate；workflow 的 carrier 分支仍会因 phase=plugin fail-closed（契约测试覆盖）。
	const resumed = await prepare(fixture, "v3.2.4-alpha.2", { resumeUnknown: true, resumeReason: "#219 phase" });
	assert.equal(resumed.ok, true, JSON.stringify(resumed.reasons));
});

test("release-gate CLI: plugin content identity is verified when require-plugin is set", (t) => {
	const content = "c".repeat(64);
	const fixture = makeGateFixture(t, {
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("plugin-id"), pluginContentSha256: content }],
		carrierVisible: true,
		intents: [{
			tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app",
			build: 33, integrity: fixtureIntegrity("plugin-id"), pluginIntegrity: `sha512-${"E".repeat(86)}==`,
			status: "carrier-published",
		}],
	});
	// 插件不可见：require-plugin 必须失败；不 require 时只核 carrier。
	const missing = runGateCli([
		"verify-release-identity", "--root", fixture.root, "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--adapters", FAKE_ADAPTERS,
		"--plugin-content-sha256", content, "--require-plugin", "--json",
	], { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile });
	assert.equal(missing.status, 1);
	assert.ok(JSON.parse(missing.stdout).reasons.some((item) => item.code === "plugin-version-missing"));

	// 插件可见但内容不符：恢复必须被拒。
	const artifact = addPluginArtifact(t, fixture, { contentDigest: "not-the-expected-content" });
	const mismatch = runGateCli([
		"verify-release-identity", "--root", fixture.root, "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--adapters", FAKE_ADAPTERS,
		"--plugin-content-sha256", content, "--require-plugin", "--json",
	], { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile });
	assert.equal(mismatch.status, 1);
	assert.ok(JSON.parse(mismatch.stdout).reasons.some((item) => item.code === "plugin-content-mismatch"));

	// 内容一致：通过。
	const good = makeGateFixture(t, {
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("plugin-id2"), pluginContentSha256: "d".repeat(64) }],
		carrierVisible: true,
		intents: [{
			tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app",
			build: 33, integrity: fixtureIntegrity("plugin-id2"), pluginIntegrity: `sha512-${"E".repeat(86)}==`,
			status: "carrier-published",
		}],
	});
	const goodArtifact = addPluginArtifact(t, good, { contentDigest: "expected" });
	// carrier 内嵌的 pluginContentSha256 与本地 manifest 必须指向同一内容。
	const goodState = JSON.parse(fs.readFileSync(good.stateFile, "utf8"));
	goodState.npm.metadata["3.2.4-alpha.2-app"].pluginContentSha256 = goodArtifact.actualDigest;
	fs.writeFileSync(good.stateFile, `${JSON.stringify(goodState, null, 2)}\n`);
	// 用实际内容摘要作为期望（模拟本地 manifest）。
	const ok = runGateCli([
		"verify-release-identity", "--root", good.root, "--policy", good.policyFile,
		"--tag", "v3.2.4-alpha.2", "--adapters", FAKE_ADAPTERS,
		"--plugin-content-sha256", goodArtifact.actualDigest, "--require-plugin", "--json",
	], { ...process.env, DSH_RELEASE_FAKE_STATE: good.stateFile });
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
	assert.equal(JSON.parse(ok.stdout).pluginVisible, true);

	// SRI 不同（digest 相同）→ 拒绝恢复（pluginContentDigest 不覆盖 cordis.patch/bundleDependencies）。
	const sriFixture = makeGateFixture(t, {
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("plugin-sri"), pluginContentSha256: "e".repeat(64) }],
		carrierVisible: true,
		intents: [{
			tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app",
			build: 33, integrity: fixtureIntegrity("plugin-sri"), pluginIntegrity: `sha512-${"F".repeat(86)}==`,
			status: "carrier-published",
		}],
	});
	const sriArtifact = addPluginArtifact(t, sriFixture, { contentDigest: "expected" });
	const sriState = JSON.parse(fs.readFileSync(sriFixture.stateFile, "utf8"));
	sriState.npm.metadata["3.2.4-alpha.2-app"].pluginContentSha256 = sriArtifact.actualDigest;
	fs.writeFileSync(sriFixture.stateFile, `${JSON.stringify(sriState, null, 2)}\n`);
	const sriMismatch = runGateCli([
		"verify-release-identity", "--root", sriFixture.root, "--policy", sriFixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--adapters", FAKE_ADAPTERS,
		"--plugin-content-sha256", sriArtifact.actualDigest, "--require-plugin", "--json",
	], { ...process.env, DSH_RELEASE_FAKE_STATE: sriFixture.stateFile });
	assert.equal(sriMismatch.status, 1);
	assert.ok(JSON.parse(sriMismatch.stdout).reasons.some((item) => item.code === "plugin-integrity-mismatch"));

	// intent 未记录 pluginIntegrity → manual/fail-closed（不自动恢复）。
	const noSRI = makeGateFixture(t, {
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("plugin-nosri"), pluginContentSha256: "f".repeat(64) }],
		carrierVisible: true,
		intents: [{
			tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app",
			build: 33, integrity: fixtureIntegrity("plugin-nosri"), status: "carrier-published",
		}],
	});
	const noSRIArtifact = addPluginArtifact(t, noSRI, { contentDigest: "expected" });
	const noSRIState = JSON.parse(fs.readFileSync(noSRI.stateFile, "utf8"));
	noSRIState.npm.metadata["3.2.4-alpha.2-app"].pluginContentSha256 = noSRIArtifact.actualDigest;
	fs.writeFileSync(noSRI.stateFile, `${JSON.stringify(noSRIState, null, 2)}\n`);
	const noSRICheck = runGateCli([
		"verify-release-identity", "--root", noSRI.root, "--policy", noSRI.policyFile,
		"--tag", "v3.2.4-alpha.2", "--adapters", FAKE_ADAPTERS,
		"--plugin-content-sha256", noSRIArtifact.actualDigest, "--require-plugin", "--json",
	], { ...process.env, DSH_RELEASE_FAKE_STATE: noSRI.stateFile });
	assert.equal(noSRICheck.status, 1);
	assert.ok(JSON.parse(noSRICheck.stdout).reasons.some((item) => item.code === "release-intent-plugin-integrity-missing"));
});

test("release-gate CLI: publishing requires an attempt phase", (t) => {
	const fixture = makeGateFixture(t);
	const env = { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile };
	// 先建 submitted。
	const record = runGateCli(["record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--build", "33", "--json"], env);
	assert.equal(record.status, 0, record.stdout + record.stderr);
	const missingPhase = runGateCli(["mark-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--status", "publishing", "--json"], env);
	assert.equal(missingPhase.status, 1);
	assert.ok(JSON.parse(missingPhase.stdout).reasons.some((item) => item.code === "release-intent-publish-phase-required"));
	const withPhase = runGateCli(["mark-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--status", "publishing", "--publish-phase", "carrier", "--json"], env);
	assert.equal(withPhase.status, 0, withPhase.stdout + withPhase.stderr);
	const policy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	assert.equal(policy.intents.at(-1).publishPhase, "carrier");
	assert.match(policy.intents.at(-1).publishRequestedAt, /^\d{4}-\d{2}-\d{2}T/);
});
