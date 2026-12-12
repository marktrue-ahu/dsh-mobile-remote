// `tools/release-gate.mjs` CI 门禁测试（issue #43 / 设计稿 §5.2、§6、§11.2）。
//
// 夹具仓库 + 假 npm 适配器：覆盖已发布状态判定顺序、build 前沿、A/B 排队、
// 部分恢复、旧 tag 重跑、app/latest 决策、release intent 与 unknown 阻断。
import assert from "node:assert/strict";
import crypto from "node:crypto";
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
import { createWriteSink } from "./helpers/release-write-sink.mjs";
import { gatePrepare } from "../tools/release-gate.mjs";
import { fileIntegrity } from "../tools/lib/release-adapters.mjs";
import { applyReleaseIntent, assertNoOpenReleaseIntents, latestReleaseIntent, parseBuildPolicy } from "../tools/lib/release-policy.mjs";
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
	// #220 S1：默认给「合法空 time 视图」（包存在、本视图无条目）；需要测缺失/非法/正信号时显式覆盖。
	times = { k: "valid", value: {} },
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
			...(typeof carrier.pluginContentSha256 === "string" ? { pluginContentSha256: carrier.pluginContentSha256 } : {}),
		};
	}
	const state = {
		releaseMeta: null,
		tags: [],
		tagFiles: {},
		remoteTags: {},
		npm: { versions, metadata, distTags, tarballs: {}, times },
	};
	const stateFile = writeFakeState(dir, state);
	const callsFile = path.join(dir, "fake-calls.jsonl");
	const adapters = createAdapters({
		env: { ...process.env, DSH_RELEASE_FAKE_STATE: stateFile, DSH_RELEASE_FAKE_CALLS: callsFile },
	});
	return { dir, root, policyFile, stateFile, callsFile, adapters, policy: policySeed };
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
	// #220 S1：partial-carrier 续发插件必须有 arm 证据（本 tag 的未结意图）——真实流程在
	// publish 之前一定写过 submitted 意图，没有它说明 carrier 是被流程外发出去的。
	const armEvidence = [{
		tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app",
		build: 33, status: "submitted", integrity: fixtureIntegrity("own"),
	}];
	const partial = makeGateFixture(t, { carriers: [own], carrierVisible: true, intents: armEvidence });
	const result = await prepare(partial, "v3.2.4-alpha.2");
	assert.equal(result.ok, true, JSON.stringify(result.reasons));
	assert.equal(result.state, "partial-carrier");
	assert.equal(result.partialOwnCarrierBuild, 33);
	assert.equal(result.frontier, 28, "前沿必须排除自身 carrier");

	const expired = makeGateFixture(t, {
		carriers: [own, { version: "3.2.4-alpha.3-app", appVersion: "3.2.4+34", integrity: fixtureIntegrity("newer") }],
		carrierVisible: true,
		intents: armEvidence,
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

	// #220 S1（原期望固化了不安全前提）：旧实现里「已完全发布的旧 tag + 本 tag 意图未结」只读
	// 成功、只打 warning，于是关闭意图的步骤永远没人做。现在必须 fail-closed 并给出 stable reason。
	const publishedRerunSameTag = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.1",
		carriers: [{ version: "3.2.4-alpha.1-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("alpha1") }],
		pluginVisible: true,
		carrierVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.2", app: "3.2.4-alpha.2-app" },
		intents: [unknownIntent],
	});
	const readOnlySameTag = await prepare(publishedRerunSameTag, "v3.2.4-alpha.1");
	assert.equal(readOnlySameTag.ok, false, "双可见但本 tag 意图未结不得报成功");
	assert.equal(readOnlySameTag.state, "fully-published", "状态判定仍要输出，供人按 §10.3 恢复");
	assert.ok(codes(readOnlySameTag).includes("intent-open-needs-resume"));
	assert.equal(readOnlySameTag.leftoverIntent?.status, "unknown");

	// 其它 tag 的 unknown 意图不阻断「历史 tag 只读重跑」（它阻断的是新发布/通道移动）。
	const publishedRerunOtherTag = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.1",
		carriers: [{ version: "3.2.4-alpha.1-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("alpha1") }],
		pluginVisible: true,
		carrierVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.2", app: "3.2.4-alpha.2-app" },
		intents: [{ ...unknownIntent, tag: "v3.2.4-alpha.9", pluginVersion: "3.2.4-alpha.9", carrierVersion: "3.2.4-alpha.9-app" }],
	});
	const readOnlyOtherTag = await prepare(publishedRerunOtherTag, "v3.2.4-alpha.1");
	assert.equal(readOnlyOtherTag.ok, true, JSON.stringify(readOnlyOtherTag.reasons));
	assert.equal(readOnlyOtherTag.state, "fully-published");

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

	// 迟到可见（v3.4.1 事故序列）：下一次运行看到 plugin+carrier，但意图仍是 submitted →
	// #220 S1 要求显式阻断（intent-open-needs-resume），不能只读 PASS 把未结会话留成绿色。
	const visible = makeGateFixture(t, {
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("late") }],
		pluginVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.1", app: "3.2.4-alpha.2-app" },
		intents: [intent],
	});
	const late = await prepare(visible, "v3.2.4-alpha.2");
	assert.equal(late.state, "fully-published");
	assert.equal(late.ok, false, "双可见 + 意图未结不得只读成功");
	assert.ok(codes(late).includes("intent-open-needs-resume"));
	assert.match(String(late.nextAction ?? ""), /§10\.3/);
});

// ── record / mark intent + verify CLI ─────────────────────────────────────────────

test("release-gate CLI: record-intent writes submitted intent idempotently, mark-intent closes unknown", (t) => {
	const fixture = makeGateFixture(t);
	const env = { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile };
	// #220 S1-6：期望 integrity 只能由产物字节推导（--carrier-file），不再接受手填。
	const carrierFile = path.join(fixture.dir, "app-carrier.tgz");
	const carrierBytes = Buffer.from("fake carrier tgz bytes for S1-6");
	fs.writeFileSync(carrierFile, carrierBytes);
	const derivedIntegrity = `sha512-${crypto.createHash("sha512").update(carrierBytes).digest("base64")}`;
	const args = [
		CLI, "record-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--build", "33",
		"--carrier-file", carrierFile, "--json",
	];
	const first = spawnSync(process.execPath, args, { encoding: "utf8", env });
	assert.equal(first.status, 0, first.stderr);
	const firstResult = JSON.parse(first.stdout);
	assert.equal(firstResult.changed, true);
	assert.equal(firstResult.intent.status, "submitted");
	assert.equal(firstResult.intent.integrity, derivedIntegrity, "期望 integrity 必须等于产物字节实算值");
	const policy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	assert.equal(policy.intents.length, 1);
	assert.equal(policy.intents[0].status, "submitted");

	const second = spawnSync(process.execPath, args, { encoding: "utf8", env });
	assert.equal(second.status, 0, second.stderr);
	assert.equal(JSON.parse(second.stdout).changed, false, "同一意图必须幂等");

	// 重跑/部分恢复时重建产物字节可能不同：--resume 必须允许同一会话继续，而不是误报冲突。
	// #220 S1.5：重建字节与已封存期望不同 → 同 tag 续发不再是「免证据 --resume」，必须冲突阻断。
	const rebuiltFile = path.join(fixture.dir, "app-carrier-rebuilt.tgz");
	fs.writeFileSync(rebuiltFile, Buffer.from("rebuilt carrier bytes (not byte-stable)"));
	const rebuilt = spawnSync(process.execPath, [
		CLI, "record-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--build", "33",
		"--carrier-file", rebuiltFile, "--json",
	], { encoding: "utf8", env });
	assert.equal(rebuilt.status, 1, "重建字节必须阻断（不得静默续用旧意图）");
	assert.ok(JSON.parse(rebuilt.stdout).reasons.some((item) => item.code === "release-intent-conflict"));

	// 无 arm 的 --resume 一律拒绝（旧「无证据复用 open intent」捷径已关闭）。
	const noArmResume = spawnSync(process.execPath, [
		CLI, "record-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--build", "33",
		"--carrier-file", rebuiltFile, "--resume", "--operator", "ops", "--json",
	], { encoding: "utf8", env });
	assert.equal(noArmResume.status, 1);
	assert.ok(JSON.parse(noArmResume.stdout).reasons.some((item) => item.code === "carrier-not-verified"));

	const marked = spawnSync(process.execPath, [
		CLI, "mark-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--status", "unknown", "--note", "visibility timeout", "--json",
	], { encoding: "utf8", env });
	assert.equal(marked.status, 0, marked.stderr);
	const markedPolicy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	assert.equal(markedPolicy.intents.at(-1).status, "unknown");

	// #220 S2-lite：published 必须以双端 verified arm + registry 实测收口；没有 arm 一律拒绝。
	const beforePublished = fs.readFileSync(fixture.policyFile, "utf8");
	const noArm = runGateCli([
		"mark-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--status", "published",
		"--integrity", derivedIntegrity,
		"--plugin-integrity", `sha512-${"B".repeat(86)}==`, "--json",
	], env);
	assert.equal(noArm.status, 1);
	assert.ok(JSON.parse(noArm.stdout).reasons.some((item) => item.code === "arm-not-verified"));
	assert.equal(fs.readFileSync(fixture.policyFile, "utf8"), beforePublished, "缺 arm 不得写策略文件");
});

test("record-intent：期望 integrity 必须由产物字节推导，手填/不符都拒绝且写次数为 0", (t) => {
	const fixture = makeGateFixture(t);
	const env = { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile, DSH_RELEASE_FAKE_CALLS: fixture.callsFile };
	const carrierFile = path.join(fixture.dir, "app-carrier.tgz");
	fs.writeFileSync(carrierFile, Buffer.from("carrier bytes"));
	const realIntegrity = `sha512-${crypto.createHash("sha512").update(fs.readFileSync(carrierFile)).digest("base64")}`;
	const basePolicy = fs.readFileSync(fixture.policyFile, "utf8");

	const handTyped = runGateCli([
		"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--build", "33",
		"--integrity", `sha512-${"A".repeat(86)}==`, "--json",
	], env);
	assert.equal(handTyped.status, 1, "手填 expected integrity 必须拒绝");
	assert.ok(JSON.parse(handTyped.stdout).reasons.some((item) => item.code === "expected-integrity-not-derived"));

	const missing = runGateCli([
		"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--build", "33", "--json",
	], env);
	assert.equal(missing.status, 1);
	assert.ok(JSON.parse(missing.stdout).reasons.some((item) => item.code === "expected-integrity-missing"));

	const mismatched = runGateCli([
		"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--build", "33",
		"--carrier-file", carrierFile, "--integrity", `sha512-${"B".repeat(86)}==`, "--json",
	], env);
	assert.equal(mismatched.status, 1);
	assert.ok(JSON.parse(mismatched.stdout).reasons.some((item) => item.code === "expected-integrity-mismatch"));

	const unreadable = runGateCli([
		"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--build", "33",
		"--carrier-file", path.join(fixture.dir, "missing.tgz"), "--json",
	], env);
	assert.equal(unreadable.status, 1);
	assert.ok(JSON.parse(unreadable.stdout).reasons.some((item) => item.code === "carrier-file-unreadable"));

	assert.equal(fs.readFileSync(fixture.policyFile, "utf8"), basePolicy, "四条拒绝路径都不得写策略文件");
	assert.equal(createWriteSink({ policyFile: fixture.policyFile, callsFile: fixture.callsFile }).total(), 0);

	const ok = runGateCli([
		"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--build", "33",
		"--carrier-file", carrierFile, "--integrity", realIntegrity, "--json",
	], env);
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
	assert.equal(JSON.parse(ok.stdout).intent.integrity, realIntegrity);
});

// ── #220 S2-lite：arm 写前账 + 以账本判定的恢复路径 ─────────────────────────────────

const PLUGIN_CONTENT_SHA = "c".repeat(64);

function recoveryFixture(t, overrides = {}) {
	// 先建空文件占位，再用**真实字节**的 SRI 回写 policy/state（arm 模型要求
	// 「意图封存的期望」与「产物字节」一致，否则 record-verified 必然 arm-sri-mismatch）。
	const carrierIntegrity = fixtureIntegrity("carrier-sealed");
	const intent = {
		tag: "v3.2.4-alpha.2",
		pluginVersion: "3.2.4-alpha.2",
		carrierVersion: "3.2.4-alpha.2-app",
		build: 33,
		status: "submitted",
		integrity: carrierIntegrity,
		pluginContentSha256: PLUGIN_CONTENT_SHA,
		appVersion: "3.2.4+33",
	};
	const fixture = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.2",
		build: 33,
		carriers: [{
			version: "3.2.4-alpha.2-app",
			appVersion: "3.2.4+33",
			integrity: carrierIntegrity,
			pluginContentSha256: PLUGIN_CONTENT_SHA,
		}],
		carrierVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.1", app: "3.2.4-alpha.1-app" },
		intents: [intent],
		times: { k: "valid", value: { "3.2.4-alpha.2-app": "2026-12-11T14:18:42.000Z" } },
		...overrides,
	});
	const carrierFile = path.join(fixture.dir, "carrier.tgz");
	const pluginFile = path.join(fixture.dir, "plugin.tgz");
	fs.writeFileSync(carrierFile, Buffer.from("carrier bytes sealed before publish"));
	fs.writeFileSync(pluginFile, Buffer.from("plugin bytes sealed before publish"));
	// 用真实字节 SRI 回写意图期望与 registry 观测（两者必须一致，才是「发布前封存」）。
	const sealedCarrierSri = fileIntegrity(carrierFile);
	const policy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	policy.intents[0].integrity = sealedCarrierSri;
	fs.writeFileSync(fixture.policyFile, `${JSON.stringify(policy, null, 2)}\n`);
	const state = JSON.parse(fs.readFileSync(fixture.stateFile, "utf8"));
	if (state.npm.metadata["3.2.4-alpha.2-app"]) {
		state.npm.metadata["3.2.4-alpha.2-app"].dist.integrity = sealedCarrierSri;
	}
	fs.writeFileSync(fixture.stateFile, `${JSON.stringify(state, null, 2)}\n`);
	return { ...fixture, carrierFile, pluginFile, carrierIntegrity: sealedCarrierSri };
}

/** 让插件版本在 registry 可见（metadata integrity = 原始插件字节 SRI）。 */
function makePluginVisible(fixture) {
	const state = JSON.parse(fs.readFileSync(fixture.stateFile, "utf8"));
	if (!state.npm.versions.includes("3.2.4-alpha.2")) state.npm.versions.push("3.2.4-alpha.2");
	state.npm.metadata["3.2.4-alpha.2"] = {
		version: "3.2.4-alpha.2",
		dist: { integrity: fileIntegrity(fixture.pluginFile) },
	};
	fs.writeFileSync(fixture.stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

function gateCli(fixture, args, extraEnv = {}) {
	return runGateCli(args, { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile, DSH_RELEASE_FAKE_CALLS: fixture.callsFile, ...extraEnv });
}

function recordArm(fixture, kind, extra = []) {
	return gateCli(fixture, [
		"record-arm", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--kind", kind,
		kind === "carrier" ? "--carrier-file" : "--plugin-file",
		kind === "carrier" ? fixture.carrierFile : fixture.pluginFile,
		"--run-id", "48336014969", "--run-attempt", "1", "--json", ...extra,
	]);
}

function recordVerified(fixture, kind) {
	return gateCli(fixture, [
		"record-verified", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--kind", kind, "--root", fixture.root, "--adapters", FAKE_ADAPTERS,
		"--run-id", "48336014969", "--json",
	]);
}

test("#220 S2-lite record-arm：写前账幂等/冲突/单发许可/终态拒绝，危险路径写次数为 0", (t) => {
	const fixture = recoveryFixture(t);
	const first = recordArm(fixture, "carrier");
	assert.equal(first.status, 0, first.stdout + first.stderr);
	const firstResult = JSON.parse(first.stdout);
	const policy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	assert.equal(policy.intents[0].arms.length, 1);
	assert.equal(policy.intents[0].arms[0].kind, "carrier");
	assert.equal(policy.intents[0].arms[0].sri, fileIntegrity(fixture.carrierFile), "arm.sri 必须来自产物字节");
	assert.equal(policy.intents[0].arms[0].bytes, fs.statSync(fixture.carrierFile).size);
	assert.equal(policy.intents[0].arms[0].runId, 48336014969);
	assert.equal(firstResult.changed, true);

	// 同 eventId 同内容重试 → 幂等（push ACK 丢失后可安全重放）。
	const replay = recordArm(fixture, "carrier");
	assert.equal(replay.status, 0, replay.stdout + replay.stderr);
	assert.equal(JSON.parse(replay.stdout).changed, false);
	assert.equal(JSON.parse(fs.readFileSync(fixture.policyFile, "utf8")).intents[0].arms.length, 1);

	// 同 kind 换 eventId → 单发许可，拒绝（可能有在途写）。
	const secondEvent = recordArm(fixture, "carrier", ["--event-id", "48336014969-2-carrier"]);
	assert.equal(secondEvent.status, 1);
	assert.ok(JSON.parse(secondEvent.stdout).reasons.some((entry) => entry.code === "arm-already-open"));

	// 同 eventId 换字节 → arm-event-conflict。
	const otherFile = path.join(fixture.dir, "carrier-other.tgz");
	fs.writeFileSync(otherFile, Buffer.from("different bytes"));
	const conflict = gateCli(fixture, [
		"record-arm", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--kind", "carrier", "--carrier-file", otherFile, "--run-id", "48336014969", "--json",
	]);
	assert.equal(conflict.status, 1);
	assert.ok(JSON.parse(conflict.stdout).reasons.some((entry) => entry.code === "arm-event-conflict"), JSON.stringify(JSON.parse(conflict.stdout).reasons));

	// verified 之后同一 kind 不得再 arm。
	assert.equal(recordVerified(fixture, "carrier").status, 0);
	const closed = recordArm(fixture, "carrier", ["--event-id", "48336014969-3-carrier"]);
	assert.equal(closed.status, 1);
	assert.ok(JSON.parse(closed.stdout).reasons.some((entry) => entry.code === "arm-kind-closed"));
});

test("#220 S2-lite record-verified/verify-artifact：只认 arm.sri 与原始字节", (t) => {
	const fixture = recoveryFixture(t);
	// 没有 arm → 不得凭空 verified。
	const noArm = recordVerified(fixture, "plugin");
	assert.equal(noArm.status, 1);
	assert.ok(JSON.parse(noArm.stdout).reasons.some((entry) => entry.code === "arm-missing"));

	assert.equal(recordArm(fixture, "carrier").status, 0);
	// registry 可见但 integrity 与 arm 不符 → 拒绝。
	let state = JSON.parse(fs.readFileSync(fixture.stateFile, "utf8"));
	state.npm.metadata["3.2.4-alpha.2-app"].dist.integrity = fixtureIntegrity("registry-different");
	fs.writeFileSync(fixture.stateFile, `${JSON.stringify(state, null, 2)}\n`);
	const mismatch = recordVerified(fixture, "carrier");
	assert.equal(mismatch.status, 1);
	assert.ok(JSON.parse(mismatch.stdout).reasons.some((entry) => entry.code === "arm-sri-mismatch"));
	assert.equal(JSON.parse(fs.readFileSync(fixture.policyFile, "utf8")).intents[0].verified, undefined, "拒绝路径不得写 verified");

	// verify-artifact：原字节匹配；被改一个字节 → 三种 mismatch 都要报，且不做任何发布。
	state = JSON.parse(fs.readFileSync(fixture.stateFile, "utf8"));
	state.npm.metadata["3.2.4-alpha.2-app"].dist.integrity = fileIntegrity(fixture.carrierFile);
	fs.writeFileSync(fixture.stateFile, `${JSON.stringify(state, null, 2)}\n`);
	const ok = gateCli(fixture, [
		"verify-artifact", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--kind", "carrier", "--carrier-file", fixture.carrierFile, "--json",
	]);
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
	assert.equal(JSON.parse(ok.stdout).verdict, "matches-arm");

	const rebuilt = path.join(fixture.dir, "carrier-rebuilt.tgz");
	fs.writeFileSync(rebuilt, Buffer.from("rebuilt bytes (non-deterministic build)"));
	const sink = createWriteSink({ policyFile: fixture.policyFile, callsFile: fixture.callsFile });
	const bad = gateCli(fixture, [
		"verify-artifact", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--kind", "carrier", "--carrier-file", rebuilt, "--json",
	]);
	assert.equal(bad.status, 1);
	const badCodes = JSON.parse(bad.stdout).reasons.map((entry) => entry.code);
	assert.ok(badCodes.includes("artifact-sri-mismatch"));
	assert.ok(badCodes.includes("artifact-sha256-mismatch"));
	assert.ok(badCodes.includes("artifact-size-mismatch"));
	assert.equal(sink.total(), 0, "artifact 不符不得写任何东西");
});

test("gate prepare：未核销 arm 阻断普通重跑（在途写不得再发）", (t) => {
	const fixture = recoveryFixture(t);
	assert.equal(recordArm(fixture, "carrier").status, 0);
	const blocked = gateCli(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json"]);
	assert.equal(blocked.status, 1);
	assert.ok(JSON.parse(blocked.stdout).reasons.some((entry) => entry.code === "arm-unsettled"));
	const verified = recordVerified(fixture, "carrier");
	assert.equal(verified.status, 0, `${verified.stdout}${verified.stderr}`);
	const ok = gateCli(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json"]);
	console.log("DEBUG-PREPARE", ok.status, ok.stdout, ok.stderr);
	assert.equal(ok.status, 0, `status=${ok.status} ${ok.stdout}${ok.stderr}`);
	assert.equal(JSON.parse(ok.stdout).state, "partial-carrier");
});

test("record-intent --resume：以 arm 账本判定（拒绝矩阵 + 放行 + 一次性），写次数 0", (t) => {
	const cases = [];
	// 插件 arm 已存在（未核销）→ 拒绝。
	{
		const fixture = recoveryFixture(t);
		assert.equal(recordArm(fixture, "carrier").status, 0);
		assert.equal(recordVerified(fixture, "carrier").status, 0);
		assert.equal(recordArm(fixture, "plugin").status, 0);
		cases.push({ fixture, code: "arm-unsettled" });
	}
	// carrier 未 verified → 拒绝。
	{
		const fixture = recoveryFixture(t);
		assert.equal(recordArm(fixture, "carrier").status, 0);
		cases.push({ fixture, code: "carrier-not-verified" });
	}
	// 插件已有 registry 正信号（time）→ 拒绝。
	{
		const fixture = recoveryFixture(t, {
			times: { k: "valid", value: { "3.2.4-alpha.2-app": "2026-12-11T14:18:42.000Z", "3.2.4-alpha.2": "2026-12-11T14:20:00.000Z" } },
		});
		assert.equal(recordArm(fixture, "carrier").status, 0);
		assert.equal(recordVerified(fixture, "carrier").status, 0);
		cases.push({ fixture, code: "plugin-positive-signal" });
	}
	// carrier 字节与 arm 不符（registry 被改成另一份字节）→ 无法写 verified，resume 只能报未核验。
	{
		const fixture = recoveryFixture(t);
		assert.equal(recordArm(fixture, "carrier").status, 0);
		const state = JSON.parse(fs.readFileSync(fixture.stateFile, "utf8"));
		state.npm.metadata["3.2.4-alpha.2-app"].dist.integrity = fixtureIntegrity("drifted");
		fs.writeFileSync(fixture.stateFile, `${JSON.stringify(state, null, 2)}\n`);
		const verified = recordVerified(fixture, "carrier");
		assert.equal(verified.status, 1);
		assert.ok(JSON.parse(verified.stdout).reasons.some((entry) => entry.code === "arm-sri-mismatch"));
		cases.push({ fixture, code: "carrier-not-verified" });
	}
	// time 不可用 → 拒绝释放。
	{
		const fixture = recoveryFixture(t, { times: null });
		assert.equal(recordArm(fixture, "carrier").status, 0);
		assert.equal(recordVerified(fixture, "carrier").status, 0);
		cases.push({ fixture, code: "time-unavailable" });
	}
	for (const item of cases) {
		const sink = createWriteSink({ policyFile: item.fixture.policyFile, callsFile: item.fixture.callsFile });
		const result = gateCli(item.fixture, [
			"record-intent", "--policy", item.fixture.policyFile, "--tag", "v3.2.4-alpha.2",
			"--resume", "--operator", "ops", "--root", item.fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
		]);
		assert.equal(result.status, 1, `${item.code}: ${result.stdout}${result.stderr}`);
		const codes = JSON.parse(result.stdout).reasons.map((entry) => entry.code);
		assert.ok(codes.includes(item.code), `${item.code} 实际=${JSON.stringify(codes)}`);
		assert.equal(sink.total(), 0, `${item.code} 拒绝路径写次数必须为 0`);
	}
});

test("record-intent --resume 放行：意图归位 submitted + 恢复许可一次性；生产入口无 fixture 开关", (t) => {
	const fixture = recoveryFixture(t);
	assert.equal(recordArm(fixture, "carrier").status, 0);
	assert.equal(recordVerified(fixture, "carrier").status, 0);
	const resumed = gateCli(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--resume", "--operator", "ops", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
	assert.equal(JSON.parse(resumed.stdout).resumed, true);
	const policy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	const intent = latestReleaseIntent(policy, "v3.2.4-alpha.2");
	assert.equal(intent.status, "submitted");
	assert.equal(intent.recovery.history.length, 1);
	assert.match(intent.recovery.history[0].permit, /^carrier-arm:/);

	// 同一许可第二次 → already-consumed（release-intent-conflict 之前先撞 permit）。
	const again = gateCli(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--resume", "--operator", "ops", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(again.status, 1);
	const codes = JSON.parse(again.stdout).reasons.map((entry) => entry.code);
	assert.ok(codes.includes("recovery-already-consumed"), JSON.stringify(codes));

	// 生产写入口不再有 fixture 开关：未知参数 → 用法错误（exit 2），不读任何证据文件。
	const fixtureFlag = gateCli(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--resume", "--evidence", path.join(fixture.dir, "whatever.json"), "--allow-fixture-evidence",
		"--operator", "ops", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(fixtureFlag.status, 2, "fixture 开关必须不存在（usage error）");
	// 任何用户可设置的 env 也不能打开它（结构上不存在该分支）。
	const envFlag = gateCli(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--resume", "--allow-fixture-evidence", "--operator", "ops",
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	], { DSH_RELEASE_ALLOW_FIXTURE_EVIDENCE: "1", NODE_ENV: "production" });
	assert.equal(envFlag.status, 2);
});

test("record-intent --abandon：carrier 未 verified / 插件正信号 / time 不可用都拒绝；齐备后同 tag 不可复用", (t) => {
	// carrier 未 verified → 拒绝。
	{
		const fixture = recoveryFixture(t);
		assert.equal(recordArm(fixture, "carrier").status, 0);
		const sink = createWriteSink({ policyFile: fixture.policyFile, callsFile: fixture.callsFile });
		const result = gateCli(fixture, [
			"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
			"--abandon", "--operator", "ops", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
		]);
		assert.equal(result.status, 1);
		assert.ok(JSON.parse(result.stdout).reasons.some((entry) => entry.code === "carrier-not-verified"));
		assert.equal(sink.total(), 0);
	}
	// 插件正信号 → 拒绝。
	{
		const fixture = recoveryFixture(t, {
			times: { k: "valid", value: { "3.2.4-alpha.2-app": "2026-12-11T14:18:42.000Z", "3.2.4-alpha.2": "2026-12-11T14:20:00.000Z" } },
		});
		assert.equal(recordArm(fixture, "carrier").status, 0);
		assert.equal(recordVerified(fixture, "carrier").status, 0);
		const sink = createWriteSink({ policyFile: fixture.policyFile, callsFile: fixture.callsFile });
		const result = gateCli(fixture, [
			"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
			"--abandon", "--operator", "ops", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
		]);
		assert.equal(result.status, 1);
		assert.ok(JSON.parse(result.stdout).reasons.some((entry) => entry.code === "plugin-positive-signal"));
		assert.equal(sink.total(), 0);
	}
	// time 不可用 → 拒绝。
	{
		const fixture = recoveryFixture(t, { times: null });
		assert.equal(recordArm(fixture, "carrier").status, 0);
		assert.equal(recordVerified(fixture, "carrier").status, 0);
		const result = gateCli(fixture, [
			"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
			"--abandon", "--operator", "ops", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
		]);
		assert.equal(result.status, 1);
		assert.ok(JSON.parse(result.stdout).reasons.some((entry) => entry.code === "time-unavailable"));
	}
	// 齐备 → failed；同 tag 不可复用、新版本可分配。
	{
		const fixture = recoveryFixture(t);
		assert.equal(recordArm(fixture, "carrier").status, 0);
		assert.equal(recordVerified(fixture, "carrier").status, 0);
		const done = gateCli(fixture, [
			"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
			"--abandon", "--operator", "ops", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
		]);
		assert.equal(done.status, 0, done.stdout + done.stderr);
		const policy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
		const intent = latestReleaseIntent(policy, "v3.2.4-alpha.2");
		assert.equal(intent.status, "failed");
		assert.equal(intent.closedBy.action, "abandon");
		assert.equal(intent.closedBy.carrierArm.sri, fileIntegrity(fixture.carrierFile));
		assert.equal(assertNoOpenReleaseIntents(parseBuildPolicy(fs.readFileSync(fixture.policyFile, "utf8")).policy).ok, true);
		const reused = applyReleaseIntent(policy, {
			tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app", build: 33,
		});
		assert.equal(reused.ok, false);
		assert.equal(reused.reasons[0].code, "release-intent-tag-consumed");
		const next = applyReleaseIntent(policy, {
			tag: "v3.2.4-alpha.3", pluginVersion: "3.2.4-alpha.3", carrierVersion: "3.2.4-alpha.3-app", build: 34,
		});
		assert.equal(next.ok, true, JSON.stringify(next.reasons));
	}
});

test("mark-intent failed：释放型动作不得用手写证据/手填值绕过", (t) => {
	const fixture = recoveryFixture(t);
	const operator = ["--operator", "ops", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json"];
	// 手写证据文件入口已不存在（未知参数 → usage error）。
	const evidenceFlag = gateCli(fixture, [
		"mark-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--status", "failed", "--evidence", path.join(fixture.dir, "handwritten.json"), ...operator,
	]);
	assert.equal(evidenceFlag.status, 2);

	// 有未核销 arm → 拒绝（不得释放）。
	assert.equal(recordArm(fixture, "carrier").status, 0);
	const unsettled = gateCli(fixture, [
		"mark-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--status", "failed", ...operator,
	]);
	assert.equal(unsettled.status, 1);
	assert.ok(JSON.parse(unsettled.stdout).reasons.some((entry) => entry.code === "arm-unsettled"));

	// carrier verified + plugin absent（部分发布）→ 必须走 resume/abandon，不能 failed。
	assert.equal(recordVerified(fixture, "carrier").status, 0);
	const partial = gateCli(fixture, [
		"mark-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--status", "failed", ...operator,
	]);
	assert.equal(partial.status, 1);
	assert.ok(JSON.parse(partial.stdout).reasons.some((entry) => entry.code === "release-state-needs-recovery"));

	// 双端 arm 都不存在且 registry 无正信号 → 允许 failed（确实从未发出）。
	{
		const clean = recoveryFixture(t, {
			carrierVisible: false,
			carriers: [],
			times: { k: "valid", value: {} },
		});
		const sink = createWriteSink({ policyFile: clean.policyFile, callsFile: clean.callsFile });
		const done = gateCli(clean, [
			"mark-intent", "--policy", clean.policyFile, "--tag", "v3.2.4-alpha.2",
			"--status", "failed", ...operator.slice(0, 2), "--root", clean.root, "--adapters", FAKE_ADAPTERS, "--json",
		]);
		assert.equal(done.status, 0, done.stdout + done.stderr);
		assert.equal(JSON.parse(fs.readFileSync(clean.policyFile, "utf8")).intents[0].status, "failed");
		assert.ok(sink.total() >= 1);
	}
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
		intents: [{
			tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app",
			build: 33, status: "submitted", integrity: fixtureIntegrity("own-alpha2"),
		}],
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

test("gate prepare: 双可见但意图未结（submitted/unknown）→ intent-open-needs-resume 且写次数为 0", async (t) => {
	// 原期望「fully-published 重跑只读成功 + warning」固化了不安全前提：绿色重跑把未结会话
	// 永久留在账本里，后续发布被静默阻断。现在必须阻断并指向 §10.3 的证据化恢复。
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
		const sink = createWriteSink({ policyFile: fixture.policyFile, callsFile: fixture.callsFile });
		const result = await prepare(fixture, "v3.2.4-alpha.1");
		assert.equal(result.ok, false, `${status}: 双可见未结不得报成功`);
		assert.ok(codes(result).includes("intent-open-needs-resume"), `${status}: 必须给出明确 reason`);
		assert.equal(result.state, "fully-published");
		assert.equal(result.leftoverIntent?.status, status);
		assert.equal(sink.total(), 0, `${status}: 阻断路径的 npm publish / dist-tag / release-meta 写次数必须为 0`);
	}
});

// ── #220 S1-2：carrier 可见不得掩盖 plugin（顺序：先判 plugin 再给 carrier-published）──

test("gate prepare: partial-carrier 续发插件前先判 plugin —— time 正信号/不可用/无 arm 证据都阻断", async (t) => {
	const ownIntegrity = fixtureIntegrity("own");
	const own = { version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: ownIntegrity };
	const intent = {
		tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app",
		build: 33, status: "submitted", integrity: ownIntegrity,
	};
	const base = { carriers: [own], carrierVisible: true, intents: [intent] };

	// 插件在 time 中已有条目（accepted-not-visible）→ 禁止续发插件（绝不降级为「可续发」）。
	const acceptedNotVisible = makeGateFixture(t, {
		...base,
		times: { k: "valid", value: { "3.2.4-alpha.2": "2026-12-12T06:00:00.000Z" } },
	});
	const sink1 = createWriteSink({ policyFile: acceptedNotVisible.policyFile, callsFile: acceptedNotVisible.callsFile });
	const blocked = await prepare(acceptedNotVisible, "v3.2.4-alpha.2");
	assert.equal(blocked.ok, false);
	assert.ok(codes(blocked).includes("release-visibility-unknown"));
	assert.equal(sink1.total(), 0, "阻断路径写次数必须为 0");

	// time 不可用（缺失/非法）→ 无法证明插件未被接受 → 禁止续发插件。
	for (const times of [null, "not-an-object", { k: "unavailable", reason: "timeout" }]) {
		const fixture = makeGateFixture(t, { ...base, times });
		const result = await prepare(fixture, "v3.2.4-alpha.2");
		assert.equal(result.ok, false, JSON.stringify(times));
		assert.ok(codes(result).includes("plugin-time-unavailable"), JSON.stringify(times));
	}

	// 没有 arm 证据（本 tag 无未结意图）→ 不得续发插件。
	const noArm = makeGateFixture(t, { carriers: [own], carrierVisible: true, intents: [] });
	const noArmResult = await prepare(noArm, "v3.2.4-alpha.2");
	assert.equal(noArmResult.ok, false);
	assert.ok(codes(noArmResult).includes("plugin-arm-evidence-missing"));

	// 意图与本次坐标不一致 → 也不是本次会话的 arm 证据。
	const mismatched = makeGateFixture(t, {
		carriers: [own],
		carrierVisible: true,
		intents: [{ ...intent, pluginVersion: "3.2.4-alpha.1", carrierVersion: "3.2.4-alpha.1-app" }],
	});
	const mismatchResult = await prepare(mismatched, "v3.2.4-alpha.2");
	assert.equal(mismatchResult.ok, false);
	assert.ok(codes(mismatchResult).includes("plugin-arm-evidence-mismatch"));

	// 期望 integrity 与 registry 实测不符 → 身份冲突，不得续发插件（写 0）。
	const drift = makeGateFixture(t, {
		carriers: [{ ...own, integrity: fixtureIntegrity("observed-different") }],
		carrierVisible: true,
		intents: [intent],
	});
	const sink2 = createWriteSink({ policyFile: drift.policyFile, callsFile: drift.callsFile });
	const driftResult = await prepare(drift, "v3.2.4-alpha.2");
	assert.equal(driftResult.ok, false);
	assert.ok(codes(driftResult).includes("artifact-identity-mismatch"));
	assert.equal(sink2.total(), 0);

	// 证据齐备（time 合法且无插件条目 + arm 证据匹配 + carrier 身份一致）→ 允许续发插件。
	const clear = makeGateFixture(t, base);
	const clearResult = await prepare(clear, "v3.2.4-alpha.2");
	assert.equal(clearResult.ok, true, JSON.stringify(clearResult.reasons));
	assert.equal(clearResult.state, "partial-carrier");
	assert.equal(clearResult.pluginEvidence, "clear-to-resume-plugin");
});

test("v3.4.1 事故序列重放：carrier 迟到可见 40 分钟，任何阶段都不得重发", async (t) => {
	const ownIntegrity = fixtureIntegrity("v341");
	const own = { version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: ownIntegrity };
	const intent = {
		tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app",
		build: 33, status: "submitted", integrity: ownIntegrity,
	};

	// 阶段 1：提交前（carrier 请求已发）——时间视图里还没有条目。
	const before = makeGateFixture(t, { times: { k: "valid", value: {} } });
	assert.equal((await prepare(before, "v3.2.4-alpha.2")).state, "fresh");

	// 阶段 2：carrier 请求被接受但 versions 尚不可见（time 已有 carrier 条目）→ 阻断，写 0。
	const accepted = makeGateFixture(t, {
		intents: [intent],
		times: { k: "valid", value: { "3.2.4-alpha.2-app": "2026-12-12T06:00:00.000Z" } },
	});
	const sink = createWriteSink({ policyFile: accepted.policyFile, callsFile: accepted.callsFile });
	const lateWindow = await prepare(accepted, "v3.2.4-alpha.2");
	assert.equal(lateWindow.ok, false);
	assert.ok(codes(lateWindow).includes("release-visibility-unknown"));
	assert.equal(lateWindow.state, "fresh", "versions 未更新 → 仍视为 fresh，但已被时间证据阻断");
	assert.equal(sink.total(), 0, "迟到可见窗口内不得有任何发布/标签/账本写");

	// 阶段 3：40 分钟后 carrier 可见、plugin 未发 → 允许续发插件（先判 plugin：time 无插件条目）。
	const carrierVisible = makeGateFixture(t, {
		carriers: [own],
		carrierVisible: true,
		intents: [intent],
		times: { k: "valid", value: { "3.2.4-alpha.2-app": "2026-12-12T06:40:00.000Z" } },
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.1", app: "3.2.4-alpha.1-app" },
	});
	const resume = await prepare(carrierVisible, "v3.2.4-alpha.2");
	assert.equal(resume.ok, true, JSON.stringify(resume.reasons));
	assert.equal(resume.state, "partial-carrier");
	assert.equal(resume.pluginEvidence, "clear-to-resume-plugin");

	// 阶段 4：两端都可见、意图仍未关闭（job 在 mark-published 前被杀）→ 只读重跑必须阻断。
	const bothVisible = makeGateFixture(t, {
		carriers: [own],
		pluginVisible: true,
		carrierVisible: true,
		intents: [intent],
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.2", app: "3.2.4-alpha.2-app" },
	});
	const sink2 = createWriteSink({ policyFile: bothVisible.policyFile, callsFile: bothVisible.callsFile });
	const residual = await prepare(bothVisible, "v3.2.4-alpha.2");
	assert.equal(residual.state, "fully-published");
	assert.equal(residual.ok, false);
	assert.ok(codes(residual).includes("intent-open-needs-resume"));
	assert.equal(sink2.total(), 0);
});

test("gate prepare: fully-published 只读重跑把通道收敛纳入判定（通道落后 → channel-not-converged）", async (t) => {
	const publishedIntent = {
		tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app",
		build: 33, status: "published", integrity: fixtureIntegrity("converged"),
	};
	const lagging = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.2",
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("converged") }],
		pluginVisible: true,
		carrierVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.1", app: "3.2.4-alpha.2-app" },
		intents: [publishedIntent],
	});
	const sink = createWriteSink({ policyFile: lagging.policyFile, callsFile: lagging.callsFile });
	const blocked = await prepare(lagging, "v3.2.4-alpha.2");
	assert.equal(blocked.ok, false, "通道落后于候选时不得只读成功");
	assert.ok(codes(blocked).includes("channel-not-converged"));
	assert.equal(blocked.convergence?.channel, "alpha");
	assert.equal(blocked.convergence?.current, "3.2.4-alpha.1");
	assert.equal(sink.total(), 0, "阻断路径写次数必须为 0");

	// 通道追平后同一输入只读成功（历史候选不要求相等，只要求不落后）。
	const converged = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.2",
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("converged") }],
		pluginVisible: true,
		carrierVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.3", app: "3.2.4-alpha.3-app" },
		intents: [publishedIntent],
	});
	const ok = await prepare(converged, "v3.2.4-alpha.2");
	assert.equal(ok.ok, true, JSON.stringify(ok.reasons));
	assert.equal(ok.state, "fully-published");
	assert.equal(ok.leftoverIntent, null);
});

test("verify-readonly：残留 submitted 意图 → manual（exit 2）+ 完整诊断 + 写次数为 0", (t) => {
	const fixture = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.2",
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("residual") }],
		pluginVisible: true,
		carrierVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.2", app: "3.2.4-alpha.2-app" },
		intents: [{
			tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app",
			build: 33, status: "submitted",
		}],
	});
	const sink = createWriteSink({ policyFile: fixture.policyFile, callsFile: fixture.callsFile });
	const env = { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile, DSH_RELEASE_FAKE_CALLS: fixture.callsFile };
	const result = runGateCli([
		"verify-readonly", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	], env);
	assert.equal(result.status, 2, result.stdout + result.stderr);
	const report = JSON.parse(result.stdout);
	assert.equal(report.ok, false);
	assert.equal(report.manual, true);
	assert.equal(report.verdict, "manual");
	assert.ok(report.reasons.some((item) => item.code === "intent-open-needs-resume"));
	// 仍可只读诊断（§10.3 要求）：双端可见性、意图状态、通道、app 指针都在报告里。
	assert.equal(report.diagnosis.pluginVisible, true);
	assert.equal(report.diagnosis.carrierVisible, true);
	assert.equal(report.diagnosis.intentStatus, "submitted");
	assert.equal(report.diagnosis.channel, "alpha");
	assert.equal(report.diagnosis.channelCurrent, "3.2.4-alpha.2");
	assert.equal(sink.total(), 0, "只读诊断不得有任何写（npm/dist-tag/release-meta/策略文件）");
});

test("verify-readonly：已结意图 + registry integrity 不符/不可得 → manual，不结算为成功", (t) => {
	const baseIntent = {
		tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app",
		build: 33, status: "published", integrity: fixtureIntegrity("expected"),
	};
	const drift = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.2",
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: fixtureIntegrity("observed") }],
		pluginVisible: true,
		carrierVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.2", app: "3.2.4-alpha.2-app" },
		intents: [baseIntent],
	});
	const env = { ...process.env, DSH_RELEASE_FAKE_STATE: drift.stateFile };
	const mismatch = runGateCli([
		"verify-readonly", "--policy", drift.policyFile, "--tag", "v3.2.4-alpha.2",
		"--root", drift.root, "--adapters", FAKE_ADAPTERS, "--json",
	], env);
	assert.equal(mismatch.status, 2, mismatch.stdout + mismatch.stderr);
	assert.ok(JSON.parse(mismatch.stdout).reasons.some((item) => item.code === "carrier-integrity-mismatch"));

	// 已结意图 + 一致 integrity → 只读结论（exit 0），verdict=historical-readonly。
	const consistent = makeGateFixture(t, {
		pluginVersion: "3.2.4-alpha.2",
		carriers: [{ version: "3.2.4-alpha.2-app", appVersion: "3.2.4+33", integrity: baseIntent.integrity }],
		pluginVisible: true,
		carrierVisible: true,
		distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.2", app: "3.2.4-alpha.2-app" },
		intents: [baseIntent],
	});
	const ok = runGateCli([
		"verify-readonly", "--policy", consistent.policyFile, "--tag", "v3.2.4-alpha.2",
		"--root", consistent.root, "--adapters", FAKE_ADAPTERS, "--json",
	], { ...process.env, DSH_RELEASE_FAKE_STATE: consistent.stateFile });
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
	assert.equal(JSON.parse(ok.stdout).verdict, "historical-readonly");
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
		"--tag", "v3.2.4-alpha.9", "--status", "published",
		"--integrity", `sha512-${"D".repeat(86)}==`,
		"--plugin-integrity", `sha512-${"E".repeat(86)}==`, "--json",
	], env);
	assert.equal(result.status, 1);
	assert.ok(JSON.parse(result.stdout).reasons.some((item) => item.code === "release-intent-missing"));
});
