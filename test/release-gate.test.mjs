// `tools/release/release-gate.mjs` CI 门禁测试（issue #43 / 设计稿 §5.2、§6、§11.2）。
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
import { gatePrepare } from "../tools/release/release-gate.mjs";
import { fileIntegrity } from "../tools/release/lib/release-adapters.mjs";
import { buildRecoveryEvidence } from "../tools/release/release-recovery-evidence.mjs";
import { applyReleaseIntent, assertNoOpenReleaseIntents, latestReleaseIntent, parseBuildPolicy } from "../tools/release/lib/release-policy.mjs";
import { serializeBuildPolicy } from "../tools/release/lib/release-policy.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(ROOT, "tools", "release", "release-gate.mjs");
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
	// #220 收口：默认场景是「账本后」会话（legacy 用例会显式清掉 ledger 字段）。
	for (const intent of policySeed.intents ?? []) {
		if (intent.ledger !== undefined) continue;
		intent.ledger = 2;
		intent.sealed = {
			carrier: {
				sri: intent.integrity ?? fixtureIntegrity(`sealed-carrier-${intent.tag}`),
				sha256: "a".repeat(64),
				bytes: 1024,
			},
			plugin: { sri: fixtureIntegrity(`sealed-plugin-${intent.tag}`), sha256: "b".repeat(64), bytes: 2048 },
		};
	}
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
	// #221 R04：普通 tag 重跑不得当恢复用——只有单独授权的 resume 模式才允许续发插件。
	const blockedNormal = await prepare(partial, "v3.2.4-alpha.2");
	assert.equal(blockedNormal.ok, false);
	assert.ok(codes(blockedNormal).includes("partial-release-needs-authorized-resume"));
	const result = await prepare(partial, "v3.2.4-alpha.2", { mode: "resume" });
	assert.equal(result.ok, true, JSON.stringify(result.reasons));
	assert.equal(result.state, "partial-carrier");
	assert.equal(result.partialOwnCarrierBuild, 33);
	assert.equal(result.frontier, 28, "前沿必须排除自身 carrier");

	const expired = makeGateFixture(t, {
		carriers: [own, { version: "3.2.4-alpha.3-app", appVersion: "3.2.4+34", integrity: fixtureIntegrity("newer") }],
		carrierVisible: true,
		intents: armEvidence,
	});
	const expiredResult = await prepare(expired, "v3.2.4-alpha.2", { mode: "resume" });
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
	const pluginFile = path.join(fixture.dir, "plugin.tgz");
	fs.writeFileSync(pluginFile, Buffer.from("fake plugin tgz bytes for S1-6"));
	const derivedIntegrity = `sha512-${crypto.createHash("sha512").update(carrierBytes).digest("base64")}`;
	const args = [
		CLI, "record-intent", "--policy", fixture.policyFile,
		"--tag", "v3.2.4-alpha.2", "--build", "33",
		"--carrier-file", carrierFile, "--plugin-file", pluginFile, "--json",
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
		"--carrier-file", rebuiltFile, "--plugin-file", pluginFile, "--json",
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
	assert.ok(JSON.parse(noArmResume.stdout).reasons.some((item) => item.code === "carrier-not-verified"), noArmResume.stdout);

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
	const pluginFile = path.join(fixture.dir, "plugin.tgz");
	fs.writeFileSync(carrierFile, Buffer.from("carrier bytes"));
	fs.writeFileSync(pluginFile, Buffer.from("plugin bytes"));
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
		"--carrier-file", carrierFile, "--plugin-file", pluginFile, "--integrity", `sha512-${"B".repeat(86)}==`, "--json",
	], env);
	assert.equal(mismatched.status, 1);
	assert.ok(JSON.parse(mismatched.stdout).reasons.some((item) => item.code === "expected-integrity-mismatch"));

	const unreadable = runGateCli([
		"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--build", "33",
		"--carrier-file", path.join(fixture.dir, "missing.tgz"), "--plugin-file", pluginFile, "--json",
	], env);
	assert.equal(unreadable.status, 1);
	assert.ok(JSON.parse(unreadable.stdout).reasons.some((item) => item.code === "carrier-file-unreadable"));

	assert.equal(fs.readFileSync(fixture.policyFile, "utf8"), basePolicy, "四条拒绝路径都不得写策略文件");
	assert.equal(createWriteSink({ policyFile: fixture.policyFile, callsFile: fixture.callsFile }).total(), 0);

	const ok = runGateCli([
		"record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--build", "33",
		"--carrier-file", carrierFile, "--plugin-file", pluginFile, "--integrity", realIntegrity, "--json",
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
	const sealedPluginSri = fileIntegrity(pluginFile);
	const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
	const policy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	policy.intents[0].integrity = sealedCarrierSri;
	policy.intents[0].ledger = 2;
	policy.intents[0].sealed = {
		carrier: { sri: sealedCarrierSri, sha256: sha256(carrierFile), bytes: fs.statSync(carrierFile).size },
		plugin: { sri: sealedPluginSri, sha256: sha256(pluginFile), bytes: fs.statSync(pluginFile).size },
	};
	fs.writeFileSync(fixture.policyFile, `${JSON.stringify(policy, null, 2)}\n`);
	const state = JSON.parse(fs.readFileSync(fixture.stateFile, "utf8"));
	if (state.npm.metadata["3.2.4-alpha.2-app"]) {
		state.npm.metadata["3.2.4-alpha.2-app"].dist.integrity = sealedCarrierSri;
	}
	fs.writeFileSync(fixture.stateFile, `${JSON.stringify(state, null, 2)}\n`);
	return { ...fixture, carrierFile, pluginFile, carrierIntegrity: sealedCarrierSri, pluginSri: sealedPluginSri };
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

const RECOVERY_TAG = "v3.2.4-alpha.2";
const RECOVERY_RUN_ID = 48336014969;
const RECOVERY_TAG_OID = "c".repeat(40);
const RECOVERY_TOOLS_COMMIT = "d".repeat(40);

/** 远端 tag 注册（恢复证据需要 tag→commit 绑定；fake git 的 remoteTags）。 */
function registerRemoteTag(fixture, { tag = RECOVERY_TAG, sha = RECOVERY_TAG_OID } = {}) {
	const state = JSON.parse(fs.readFileSync(fixture.stateFile, "utf8"));
	state.remoteTags = { origin: [{ name: tag, sha }] };
	fs.writeFileSync(fixture.stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

/** 用生产构造函数生成一份真实恢复证据（不是手写 JSON；校验器直接消费）。 */
function writeRecoveryEvidence(fixture, {
	tag = RECOVERY_TAG,
	runId = RECOVERY_RUN_ID,
	tagOid = RECOVERY_TAG_OID,
	toolsCommit = RECOVERY_TOOLS_COMMIT,
	collectedAt = new Date().toISOString(),
	runStatus = "completed",
	attemptStatus = "completed",
	artifactExpired = false,
	includeArtifact = true,
} = {}) {
	const bundle = buildRecoveryEvidence({
		repo: "marktrue-ahu/dsh-mobile-remote",
		tag,
		tagOid,
		run: { id: runId, run_attempt: 2, status: runStatus, conclusion: runStatus === "completed" ? "failure" : null, head_sha: tagOid, event: "push", created_at: collectedAt, updated_at: collectedAt },
		attempts: [
			{ run_attempt: 1, status: "completed", conclusion: "failure", created_at: collectedAt, updated_at: collectedAt },
			{ run_attempt: 2, status: attemptStatus, conclusion: attemptStatus === "completed" ? "failure" : null, created_at: collectedAt, updated_at: collectedAt },
		],
		runsForTag: [{ id: runId, run_attempt: 2, status: runStatus, conclusion: runStatus === "completed" ? "failure" : null, head_sha: tagOid, created_at: collectedAt, updated_at: collectedAt }],
		artifacts: includeArtifact ? [{ id: 1, name: `release-artifacts-${tag}-${runId}`, size_in_bytes: 4096, expired: artifactExpired, created_at: collectedAt, expires_at: collectedAt }] : [],
		toolsCommit,
		collectedAt,
		ghBin: "gh",
		command: "gh api (fixture via production builder)",
	});
	const file = path.join(fixture.dir, `recovery-evidence-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
	fs.writeFileSync(file, `${JSON.stringify(bundle, null, 2)}\n`);
	return file;
}

function resumeArgs(fixture, evidenceFile, extra = []) {
	return [
		"record-intent", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG,
		"--resume", "--operator", "ops",
		"--reason", "carrier visible, plugin never dispatched after the run was killed",
		"--confirm-no-manual-publish", "I confirm no extra manual npm publish happened for this tag",
		"--evidence", evidenceFile,
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json", ...extra,
	];
}

function terminateArgs(fixture, evidenceFile, extra = []) {
	return [
		"record-intent", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG,
		"--abandon", "--operator", "ops",
		"--reason", "retire this tag: carrier verified, plugin was never dispatched",
		"--confirm-terminate", "I confirm terminating this tag and moving to a new version",
		"--evidence", evidenceFile,
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json", ...extra,
	];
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
		"--kind", "carrier", "--carrier-file", otherFile, "--run-id", "48336014969",
		// 显式绑定首次 arm 的 eventId；否则 CI 重跑时默认事件 ID 取
		// GITHUB_RUN_ATTEMPT（attempt=2 会变成新事件），测试不再是「同 eventId 换字节」。
		"--event-id", "48336014969-1-carrier", "--json",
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

	// verify-artifact 对照**首次发布封存的期望**（不是 arm）：因此可以、也必须在 arm 之前调用。
	const ok = gateCli(fixture, [
		"verify-artifact", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--kind", "carrier", "--carrier-file", fixture.carrierFile, "--json",
	]);
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
	assert.equal(JSON.parse(ok.stdout).verdict, "matches-sealed-expectation");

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
	// #221 R04：普通模式对 partial-carrier 一律拒绝（中断恢复必须单独授权）。
	const normal = gateCli(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json"]);
	assert.equal(normal.status, 1);
	assert.ok(JSON.parse(normal.stdout).reasons.some((entry) => entry.code === "partial-release-needs-authorized-resume"));
	const ok = gateCli(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--mode", "resume", "--json"]);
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
	registerRemoteTag(fixture);
	const evidenceFile = writeRecoveryEvidence(fixture);
	const resumed = gateCli(fixture, resumeArgs(fixture, evidenceFile));
	assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
	assert.equal(JSON.parse(resumed.stdout).resumed, true);
	const policy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	const intent = latestReleaseIntent(policy, "v3.2.4-alpha.2");
	assert.equal(intent.status, "submitted");
	assert.equal(intent.recovery.history.length, 1);
	// permit 由 tag+run+tagOid 确定（重新采集证据不会让一次性失效）；bundle digest 单独留痕。
	assert.match(intent.recovery.history[0].permit, /^resume:v3\.2\.4-alpha\.2:48336014969:/);
	assert.match(intent.recovery.history[0].bundleDigest, /^sha256:[0-9a-f]{64}$/);
	assert.match(intent.recovery.history[0].reason, /carrier visible/);
	assert.match(intent.recovery.history[0].confirm, /no extra manual npm publish/);

	// 同一许可第二次（哪怕重新采集证据）→ already-consumed。
	const again = gateCli(fixture, resumeArgs(fixture, writeRecoveryEvidence(fixture)));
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
		registerRemoteTag(fixture);
		const done = gateCli(fixture, terminateArgs(fixture, writeRecoveryEvidence(fixture)));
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
	// #221 R06：mark-intent 显式拒绝 --evidence（手写证据不能从这里开洞）。
	const evidenceFlag = gateCli(fixture, [
		"mark-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--status", "failed", "--evidence", path.join(fixture.dir, "handwritten.json"), ...operator,
	]);
	assert.equal(evidenceFlag.status, 1);
	assert.ok(JSON.parse(evidenceFlag.stdout).reasons.some((entry) => entry.code === "evidence-flag-not-accepted"));
	// 不存在的 fixture 开关仍然是 usage error（参数解析层面不存在）。
	const fixtureSwitch = gateCli(fixture, [
		"mark-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2",
		"--status", "failed", "--allow-fixture-evidence", ...operator,
	]);
	assert.equal(fixtureSwitch.status, 2);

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

test("#220 收口 fix1：prepare 必须读最新同源快照（陈旧副本会误报/漏报）", (t) => {
	const fixture = recoveryFixture(t);
	// 模拟 workflow 启动时复制的旧快照（arm 之前）：看不到后续 arm → 会误放行重跑。
	const preArmCopy = path.join(fixture.dir, "build-policy.pre-arm.json");
	fs.copyFileSync(fixture.policyFile, preArmCopy);
	assert.equal(recordArm(fixture, "carrier").status, 0);
	// arm 之后、核销之前的副本：看到 armed → arm-unsettled。
	const armedCopy = path.join(fixture.dir, "build-policy.armed.json");
	fs.copyFileSync(fixture.policyFile, armedCopy);
	assert.equal(recordVerified(fixture, "carrier").status, 0);
	// 陈旧（armed）副本：即便真实台账已核销，仍按旧视图阻断——证明必须读最新同源文件。
	const stale = gateCli(fixture, ["prepare", "--policy", armedCopy, "--tag", "v3.2.4-alpha.2", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json"]);
	assert.equal(stale.status, 1);
	assert.ok(JSON.parse(stale.stdout).reasons.some((entry) => entry.code === "arm-unsettled"));
	// 同源最新（worktree）文件：看到 verified → 放行。
	const fresh = gateCli(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--mode", "resume", "--json"]);
	assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr);
	// 普通模式即便读到最新台账也不得续发（blocked by 授权门槛，而不是被旧快照骗过）。
	const normalAfterVerified = gateCli(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json"]);
	assert.equal(normalAfterVerified.status, 1);
	assert.ok(JSON.parse(normalAfterVerified.stdout).reasons.some((entry) => entry.code === "partial-release-needs-authorized-resume"));
	// 更旧的（arm 之前）副本会漏掉 arm：这正是「用启动快照」的危险方向，测试固化该事实。
	const missingArm = gateCli(fixture, ["prepare", "--policy", preArmCopy, "--tag", "v3.2.4-alpha.2", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--mode", "resume", "--json"]);
	assert.equal(missingArm.status, 0, "旧快照看不到 arm → 误放行（workflow 必须读最新 worktree 政策）");
});

test("#220 收口 fix3：legacy（无账本标记）意图一律不可释放/恢复/arm", (t) => {
	const fixture = recoveryFixture(t, {
		carrierVisible: false,
		carriers: [],
		times: { k: "valid", value: {} },
	});
	// 把种子意图降级成 legacy（模拟 v3.4.1 的 legacy-b514194 unknown/build81）。
	const policy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	policy.intents[0] = {
		tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", carrierVersion: "3.2.4-alpha.2-app",
		build: 33, status: "unknown", integrity: fixtureIntegrity("legacy"),
	};
	fs.writeFileSync(fixture.policyFile, `${JSON.stringify(policy, null, 2)}\n`);
	const sink = createWriteSink({ policyFile: fixture.policyFile, callsFile: fixture.callsFile });
	const ops = [
		["mark-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--status", "failed", "--operator", "ops"],
		["record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--resume", "--operator", "ops"],
		["record-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--abandon", "--operator", "ops"],
		["record-arm", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--kind", "carrier",
			"--carrier-file", fixture.carrierFile, "--run-id", "1"],
		["record-verified", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--kind", "carrier"],
	];
	for (const args of ops) {
		const result = gateCli(fixture, [...args, "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json"]);
		assert.equal(result.status, 1, `${args[0]}: ${result.stdout}${result.stderr}`);
		assert.ok(JSON.parse(result.stdout).reasons.some((entry) => entry.code === "legacy-unproven"), `${args[0]}: ${result.stdout}`);
	}
	assert.equal(sink.total(), 0, "legacy 意图的任何释放/恢复/补记都必须零写");
	// prepare 也不得把 legacy open 意图当新会话推进。
	const prepared = gateCli(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json"]);
	assert.equal(prepared.status, 1);
	assert.ok(JSON.parse(prepared.stdout).reasons.some((entry) => entry.code === "legacy-unproven"));
});

test("#220 收口 fix4：npm publish 只允许 staging（assert-staging 拒绝消费者通道）", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-staging-"));
	try {
		const policyFile = path.join(dir, "build-policy.json");
		fs.writeFileSync(policyFile, `${JSON.stringify(buildPolicySeed(), null, 2)}\n`);
		const runAssert = (tag) => runGateCli(["assert-staging", "--publish-tag", tag, "--json"], process.env);
		for (const consumer of ["app", "latest", "alpha", "rc"]) {
			const result = runAssert(consumer);
			assert.equal(result.status, 1, `${consumer} 必须被拒`);
			assert.ok(JSON.parse(result.stdout).reasons.some((entry) => entry.code === "publish-tag-consumer-forbidden"));
		}
		for (const staging of ["app-staging", "release-staging", "alpha-staging"]) {
			const result = runAssert(staging);
			assert.equal(result.status, 0, `${staging}: ${result.stdout}${result.stderr}`);
			assert.equal(JSON.parse(result.stdout).verdict, "staging-only");
		}
		const weird = runAssert("production");
		assert.equal(weird.status, 1);
		assert.ok(JSON.parse(weird.stdout).reasons.some((entry) => entry.code === "publish-tag-not-staging"));
		assert.equal(runAssert("").status, 1);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("#220 收口 fix7：published 必须带通道收敛证据（通道落后/ app 指针不合法都拒绝）", (t) => {
	const fixture = recoveryFixture(t);
	assert.equal(recordArm(fixture, "carrier").status, 0);
	assert.equal(recordVerified(fixture, "carrier").status, 0);
	assert.equal(recordArm(fixture, "plugin").status, 0);
	// 插件在 registry 可见且 integrity 等于 arm（否则 verified 写不了）。
	const state = JSON.parse(fs.readFileSync(fixture.stateFile, "utf8"));
	state.npm.versions.push("3.2.4-alpha.2");
	state.npm.metadata["3.2.4-alpha.2"] = { version: "3.2.4-alpha.2", dist: { integrity: fileIntegrity(fixture.pluginFile) } };
	fs.writeFileSync(fixture.stateFile, `${JSON.stringify(state, null, 2)}\n`);
	assert.equal(recordVerified(fixture, "plugin").status, 0);
	const before = fs.readFileSync(fixture.policyFile, "utf8");
	const behind = gateCli(fixture, [
		"mark-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--status", "published",
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(behind.status, 1, `通道落后（alpha=alpha.1 < 候选）不得 published: ${behind.stdout}`);
	assert.ok(JSON.parse(behind.stdout).reasons.some((entry) => entry.code === "channel-not-converged"), behind.stdout);
	assert.equal(fs.readFileSync(fixture.policyFile, "utf8"), before, "拒绝路径不得写策略文件");
	// 通道追平 + app 指向候选后放行。
	const converged = JSON.parse(fs.readFileSync(fixture.stateFile, "utf8"));
	converged.npm.distTags.alpha = "3.2.4-alpha.2";
	converged.npm.distTags.app = "3.2.4-alpha.2-app";
	fs.writeFileSync(fixture.stateFile, `${JSON.stringify(converged, null, 2)}\n`);
	const ok = gateCli(fixture, [
		"mark-intent", "--policy", fixture.policyFile, "--tag", "v3.2.4-alpha.2", "--status", "published",
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
	assert.equal(JSON.parse(fs.readFileSync(fixture.policyFile, "utf8")).intents[0].status, "published");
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
	const partialResult = await prepare(partial, "v3.2.4-alpha.2", { mode: "resume" });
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
	assert.match(envText, /^PLUGIN_PUBLISH_TAG=release-staging$/m, "publish 只写 staging（不写消费者通道）");
	assert.match(envText, /^PLUGIN_STAGING_TAG=release-staging$/m);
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
	const blocked = await prepare(acceptedNotVisible, "v3.2.4-alpha.2", { mode: "resume" });
	assert.equal(blocked.ok, false);
	assert.ok(codes(blocked).includes("release-visibility-unknown"));
	assert.equal(sink1.total(), 0, "阻断路径写次数必须为 0");

	// time 不可用（缺失/非法）→ 无法证明插件未被接受 → 禁止续发插件。
	for (const times of [null, "not-an-object", { k: "unavailable", reason: "timeout" }]) {
		const fixture = makeGateFixture(t, { ...base, times });
		const result = await prepare(fixture, "v3.2.4-alpha.2", { mode: "resume" });
		assert.equal(result.ok, false, JSON.stringify(times));
		assert.ok(codes(result).includes("plugin-time-unavailable"), JSON.stringify(times));
	}

	// 没有 arm 证据（本 tag 无未结意图）→ 不得续发插件。
	const noArm = makeGateFixture(t, { carriers: [own], carrierVisible: true, intents: [] });
	const noArmResult = await prepare(noArm, "v3.2.4-alpha.2", { mode: "resume" });
	assert.equal(noArmResult.ok, false);
	assert.ok(codes(noArmResult).includes("plugin-arm-evidence-missing"));

	// 意图与本次坐标不一致 → 也不是本次会话的 arm 证据。
	const mismatched = makeGateFixture(t, {
		carriers: [own],
		carrierVisible: true,
		intents: [{ ...intent, pluginVersion: "3.2.4-alpha.1", carrierVersion: "3.2.4-alpha.1-app" }],
	});
	const mismatchResult = await prepare(mismatched, "v3.2.4-alpha.2", { mode: "resume" });
	assert.equal(mismatchResult.ok, false);
	assert.ok(codes(mismatchResult).includes("plugin-arm-evidence-mismatch"));

	// 期望 integrity 与 registry 实测不符 → 身份冲突，不得续发插件（写 0）。
	const drift = makeGateFixture(t, {
		carriers: [{ ...own, integrity: fixtureIntegrity("observed-different") }],
		carrierVisible: true,
		intents: [intent],
	});
	const sink2 = createWriteSink({ policyFile: drift.policyFile, callsFile: drift.callsFile });
	const driftResult = await prepare(drift, "v3.2.4-alpha.2", { mode: "resume" });
	assert.equal(driftResult.ok, false);
	assert.ok(codes(driftResult).includes("artifact-identity-mismatch"));
	assert.equal(sink2.total(), 0);

	// 证据齐备（time 合法且无插件条目 + arm 证据匹配 + carrier 身份一致）→ 允许续发插件。
	const clear = makeGateFixture(t, base);
	const clearResult = await prepare(clear, "v3.2.4-alpha.2", { mode: "resume" });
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
	const resumeNormal = await prepare(carrierVisible, "v3.2.4-alpha.2");
	assert.equal(resumeNormal.ok, false, "普通 tag 重跑不得续发插件（#221 R04）");
	assert.ok(codes(resumeNormal).includes("partial-release-needs-authorized-resume"));
	const resume = await prepare(carrierVisible, "v3.2.4-alpha.2", { mode: "resume" });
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

test("#220 收口 fix5：§10.3 命令与实现对齐（无已移除参数/未知子命令）", () => {
	const docs = fs.readFileSync(path.join(ROOT, "docs", "10-release.md"), "utf8");
	const gateSource = fs.readFileSync(path.join(ROOT, "tools", "release", "release-gate.mjs"), "utf8");
	// 1) 文档里出现的 release-gate 子命令都必须是实现支持的。
	const known = new Set([...gateSource.matchAll(/case "([a-z-]+)": result = /g)].map((match) => match[1]));
	assert.ok(known.size >= 8, `未能解析子命令表: ${[...known].join(",")}`);
	for (const match of docs.matchAll(/release-gate\.mjs\s+([a-z][a-z-]*)/g)) {
		assert.ok(known.has(match[1]), `文档引用了未知子命令 ${match[1]}`);
	}
	// 2) mark-intent 不再接受 --evidence（手写证据入口已移除）。
	assert.doesNotMatch(docs, /mark-intent[\s\S]{0,240}--evidence/);
	// 3) 恢复顺序：verify-artifact 必须先于 record-arm plugin（对照封存期望）。
	const verifyIndex = docs.indexOf("verify-artifact");
	const armIndex = docs.indexOf("record-arm --kind plugin");
	assert.ok(verifyIndex >= 0 && armIndex > verifyIndex, "文档顺序必须是 verify-artifact → record-arm plugin");
	// 4) 文档必须提到本次收口的关键约束。
	for (const needle of ["sealed", "--plugin-file", "assert-staging", "legacy-unproven", "tools_ref", "app-staging"]) {
		assert.ok(docs.includes(needle), `§10.3 缺少关键约束：${needle}`);
	}
});

// ── #221 R04/R05/R06：恢复证据强度、双包已见收敛、安全终止 ─────────────────────────

test("#221 R04 恢复证据拒绝矩阵：在途/过期/缺失/陈旧/工具不符/摘要被改 都不得放行", (t) => {
	const cases = [
		{ name: "in-flight run", build: (f) => writeRecoveryEvidence(f, { runStatus: "in_progress" }), code: "recovery-old-run-not-terminal" },
		{ name: "in-flight attempt", build: (f) => writeRecoveryEvidence(f, { attemptStatus: "in_progress" }), code: "recovery-attempt-in-flight" },
		{ name: "artifact expired", build: (f) => writeRecoveryEvidence(f, { artifactExpired: true }), code: "recovery-artifact-expired" },
		{ name: "artifact missing", build: (f) => writeRecoveryEvidence(f, { includeArtifact: false }), code: "recovery-artifact-missing" },
		{ name: "stale evidence", build: (f) => writeRecoveryEvidence(f, { collectedAt: new Date(Date.now() - 48 * 3600_000).toISOString() }), code: "recovery-evidence-stale" },
		{ name: "tools untrusted", build: (f) => writeRecoveryEvidence(f, { toolsCommit: "e".repeat(40) }), code: "recovery-tools-untrusted" },
		{ name: "run mismatch", build: (f) => writeRecoveryEvidence(f, { runId: 999 }), code: "recovery-evidence-run-mismatch" },
		{ name: "tag oid mismatch", build: (f) => writeRecoveryEvidence(f, { tagOid: "f".repeat(40) }), code: "recovery-evidence-tag-oid-mismatch" },
	];
	for (const item of cases) {
		const fixture = recoveryFixture(t);
		assert.equal(recordArm(fixture, "carrier").status, 0);
		assert.equal(recordVerified(fixture, "carrier").status, 0);
		registerRemoteTag(fixture);
		const evidenceFile = item.build(fixture);
		const sink = createWriteSink({ policyFile: fixture.policyFile, callsFile: fixture.callsFile });
		const result = gateCli(fixture, resumeArgs(fixture, evidenceFile, ["--tools-ref", RECOVERY_TOOLS_COMMIT]));
		assert.equal(result.status, 1, `${item.name}: ${result.stdout}${result.stderr}`);
		const reasonCodes = JSON.parse(result.stdout).reasons.map((entry) => entry.code);
		assert.ok(reasonCodes.includes(item.code), `${item.name} 实际=${JSON.stringify(reasonCodes)}`);
		assert.equal(sink.total(), 0, `${item.name} 拒绝路径写次数必须为 0`);
	}
});

test("#221 R04 恢复必须带维护者确认与理由（缺一项即拒绝，零写入）", (t) => {
	const fixture = recoveryFixture(t);
	assert.equal(recordArm(fixture, "carrier").status, 0);
	assert.equal(recordVerified(fixture, "carrier").status, 0);
	registerRemoteTag(fixture);
	const evidenceFile = writeRecoveryEvidence(fixture);
	const sink = createWriteSink({ policyFile: fixture.policyFile, callsFile: fixture.callsFile });
	const noConfirm = gateCli(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--resume", "--operator", "ops",
		"--reason", "carrier visible, plugin never dispatched after kill", "--evidence", evidenceFile,
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(noConfirm.status, 1);
	assert.ok(JSON.parse(noConfirm.stdout).reasons.some((entry) => entry.code === "recovery-confirmation-required"));
	const noReason = gateCli(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--resume", "--operator", "ops",
		"--confirm-no-manual-publish", "I confirm no extra manual npm publish happened",
		"--evidence", evidenceFile, "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(noReason.status, 1);
	assert.ok(JSON.parse(noReason.stdout).reasons.some((entry) => entry.code === "recovery-reason-required"));
	const noEvidence = gateCli(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--resume", "--operator", "ops",
		"--reason", "carrier visible, plugin never dispatched after kill",
		"--confirm-no-manual-publish", "I confirm no extra manual npm publish happened",
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(noEvidence.status, 1);
	assert.ok(JSON.parse(noEvidence.stdout).reasons.some((entry) => entry.code === "recovery-evidence-missing"));
	assert.equal(sink.total(), 0);
});

test("#221 R04/R06 recovery-plan：fresh/终态/已发插件一律拒绝，绝不把恢复当 fresh 发布", (t) => {
	// fresh（无意图）→ 拒绝。
	const fresh = recoveryFixture(t);
	const freshPolicy = JSON.parse(fs.readFileSync(fresh.policyFile, "utf8"));
	freshPolicy.intents = [];
	fs.writeFileSync(fresh.policyFile, `${JSON.stringify(freshPolicy, null, 2)}\n`);
	registerRemoteTag(fresh);
	const freshBlocked = gateCli(fresh, [
		"recovery-plan", "--policy", fresh.policyFile, "--tag", RECOVERY_TAG, "--action", "resume-plugin",
		"--evidence", writeRecoveryEvidence(fresh), "--root", fresh.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(freshBlocked.status, 1);
	assert.ok(JSON.parse(freshBlocked.stdout).reasons.some((entry) => entry.code === "recovery-intent-missing"));

	// 终态意图 → 拒绝（同 tag 永不复用）。
	const terminal = recoveryFixture(t);
	assert.equal(recordArm(terminal, "carrier").status, 0);
	assert.equal(recordVerified(terminal, "carrier").status, 0);
	registerRemoteTag(terminal);
	const terminalPolicy = JSON.parse(fs.readFileSync(terminal.policyFile, "utf8"));
	terminalPolicy.intents[0].status = "failed";
	fs.writeFileSync(terminal.policyFile, `${JSON.stringify(terminalPolicy, null, 2)}\n`);
	const terminalBlocked = gateCli(terminal, [
		"recovery-plan", "--policy", terminal.policyFile, "--tag", RECOVERY_TAG, "--action", "resume-plugin",
		"--evidence", writeRecoveryEvidence(terminal), "--root", terminal.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(terminalBlocked.status, 1);
	assert.ok(JSON.parse(terminalBlocked.stdout).reasons.some((entry) => entry.code === "release-intent-conflict"));

	// 插件 arm 已存在（可能已派发）→ 拒绝。
	const started = recoveryFixture(t);
	assert.equal(recordArm(started, "carrier").status, 0);
	assert.equal(recordVerified(started, "carrier").status, 0);
	assert.equal(recordArm(started, "plugin").status, 0);
	registerRemoteTag(started);
	const startedBlocked = gateCli(started, [
		"recovery-plan", "--policy", started.policyFile, "--tag", RECOVERY_TAG, "--action", "resume-plugin",
		"--evidence", writeRecoveryEvidence(started), "--root", started.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(startedBlocked.status, 1);
	assert.ok(JSON.parse(startedBlocked.stdout).reasons.some((entry) => entry.code === "arm-unsettled"));
});

test("#221 R04/R05 recovery-plan：partial-carrier 只允许 resume-plugin（要证据）或 terminate", (t) => {
	const fixture = recoveryFixture(t);
	assert.equal(recordArm(fixture, "carrier").status, 0);
	assert.equal(recordVerified(fixture, "carrier").status, 0);
	registerRemoteTag(fixture);

	const resumePlan = gateCli(fixture, [
		"recovery-plan", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--action", "resume-plugin",
		"--evidence", writeRecoveryEvidence(fixture), "--tools-ref", RECOVERY_TOOLS_COMMIT,
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(resumePlan.status, 0, resumePlan.stdout + resumePlan.stderr);
	const plan = JSON.parse(resumePlan.stdout);
	assert.equal(plan.plan, "resume-plugin");
	assert.equal(plan.state, "partial-carrier");

	// converge 只用于双包已见。
	const convergePlan = gateCli(fixture, [
		"recovery-plan", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--action", "converge",
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(convergePlan.status, 1);
	assert.ok(JSON.parse(convergePlan.stdout).reasons.some((entry) => entry.code === "recovery-not-fully-visible"));

	// terminate 允许（证据不需要原件），但必须真的是「carrier 已核验、插件未发」。
	const terminatePlan = gateCli(fixture, [
		"recovery-plan", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--action", "terminate",
		"--evidence", writeRecoveryEvidence(fixture), "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(terminatePlan.status, 0, terminatePlan.stdout + terminatePlan.stderr);
	assert.equal(JSON.parse(terminatePlan.stdout).plan, "terminate");
});

test("#221 R05 双包已见：converge 只补标签/结案，零 publish；普通重跑仍阻断", (t) => {
	const fixture = recoveryFixture(t);
	assert.equal(recordArm(fixture, "carrier").status, 0);
	assert.equal(recordVerified(fixture, "carrier").status, 0);
	assert.equal(recordArm(fixture, "plugin").status, 0);
	makePluginVisible(fixture);
	assert.equal(recordVerified(fixture, "plugin").status, 0);
	registerRemoteTag(fixture);

	// 普通 prepare：双可见但意图未结 → 阻断（不得只读 PASS）。
	const normal = gateCli(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json"]);
	assert.equal(normal.status, 1);
	assert.ok(JSON.parse(normal.stdout).reasons.some((entry) => entry.code === "intent-open-needs-resume"));

	const sink = createWriteSink({ policyFile: fixture.policyFile, callsFile: fixture.callsFile });
	// 收敛授权：一次性、需要理由。
	const converge = gateCli(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--converge",
		"--operator", "ops", "--reason", "both packages visible but channel pointer is behind",
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(converge.status, 0, converge.stdout + converge.stderr);
	const convergeAgain = gateCli(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--converge",
		"--operator", "ops", "--reason", "retry the same convergence authorization", "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(convergeAgain.status, 1);
	assert.ok(JSON.parse(convergeAgain.stdout).reasons.some((entry) => entry.code === "recovery-already-consumed"));

	// repair 模式：给出只前推的标签决策，不做任何 publish。
	const repair = gateCli(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--mode", "repair", "--json"]);
	assert.equal(repair.status, 0, repair.stdout + repair.stderr);
	const repairPayload = JSON.parse(repair.stdout);
	assert.equal(repairPayload.state, "fully-published");
	assert.equal(repairPayload.repair, true);
	assert.equal(repairPayload.appDecision, "move", "app 落后 → 只前推");
	assert.equal(repairPayload.channelDecision, "move");

	// 移动指针（测试里模拟 workflow 的 dist-tag add）+ 结案。
	const state = JSON.parse(fs.readFileSync(fixture.stateFile, "utf8"));
	state.allowWrites = true;
	state.npm.distTags.alpha = "3.2.4-alpha.2";
	state.npm.distTags.app = "3.2.4-alpha.2-app";
	fs.writeFileSync(fixture.stateFile, `${JSON.stringify(state, null, 2)}\n`);
	const published = gateCli(fixture, [
		"mark-intent", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--status", "published",
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(published.status, 0, published.stdout + published.stderr);
	assert.equal(JSON.parse(fs.readFileSync(fixture.policyFile, "utf8")).intents[0].status, "published");
	// 零 publish：只有标签移动（测试模拟）与账本写，没有任何 npm.publish。
	assert.deepEqual(sink.writes(), [], "converge 不得产生任何 npm 写/标签写");
});

// ── #221 R06：跨 tag 互斥与重复/未知/手工绕过 ─────────────────────────────────────

test("#221 R06 跨 tag 互斥：其它 tag 有未结意图时，正常发布与恢复写都被拒绝", (t) => {
	const fixture = recoveryFixture(t);
	assert.equal(recordArm(fixture, "carrier").status, 0);
	assert.equal(recordVerified(fixture, "carrier").status, 0);
	registerRemoteTag(fixture);
	// 另一个 tag 的 unknown 意图（未关闭）→ 阻断一切新的写事务。
	const policy = JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
	policy.intents.unshift({
		tag: "v3.2.4-alpha.9", pluginVersion: "3.2.4-alpha.9", carrierVersion: "3.2.4-alpha.9-app",
		build: 40, status: "unknown", ledger: 2,
		sealed: {
			carrier: { sri: fixtureIntegrity("other-carrier"), sha256: "a".repeat(64), bytes: 10 },
			plugin: { sri: fixtureIntegrity("other-plugin"), sha256: "b".repeat(64), bytes: 20 },
		},
	});
	fs.writeFileSync(fixture.policyFile, `${JSON.stringify(policy, null, 2)}\n`);
	const sink = createWriteSink({ policyFile: fixture.policyFile, callsFile: fixture.callsFile });
	// 恢复入口：plan 直接被其它 tag 的 unknown 拒绝（`release-intent-unknown` 或 `release-intent-open`）。
	const plan = gateCli(fixture, [
		"recovery-plan", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--action", "resume-plugin",
		"--evidence", writeRecoveryEvidence(fixture), "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(plan.status, 1);
	assert.ok(JSON.parse(plan.stdout).reasons.some((entry) => ["release-intent-unknown", "release-intent-open"].includes(entry.code)));
	// resume 授权同样拒绝（不会因为本 tag 的 carrier 已核验就越过其它 tag）。
	const resume = gateCli(fixture, resumeArgs(fixture, writeRecoveryEvidence(fixture)));
	assert.equal(resume.status, 1);
	assert.ok(JSON.parse(resume.stdout).reasons.some((entry) => ["release-intent-unknown", "release-intent-open"].includes(entry.code)));
	// 正常 prepare（新 tag）也拒绝。
	const prepareResult = gateCli(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json"]);
	assert.equal(prepareResult.status, 1);
	assert.equal(sink.total(), 0, "跨 tag 阻断路径写次数为 0");
});

// ── #221 P1-1：插件已发布可见但 record-verified 前被杀（arm=armed + 双包已见）─────────

test("#221 P1-1 recovery-plan converge：plugin armed 且 registry 身份相符 → 先核销再收敛；不符/不可见冻结", (t) => {
	const fixture = recoveryFixture(t);
	assert.equal(recordArm(fixture, "carrier").status, 0);
	assert.equal(recordVerified(fixture, "carrier").status, 0);
	assert.equal(recordArm(fixture, "plugin").status, 0);
	makePluginVisible(fixture); // 插件已发布且可见；**故意跳过** record-verified plugin（模拟被杀）
	registerRemoteTag(fixture);
	const envFile = path.join(fixture.dir, "github-env");
	const plan = gateCli(fixture, [
		"recovery-plan", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--action", "converge",
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--github-env", envFile, "--json",
	]);
	assert.equal(plan.status, 0, plan.stdout + plan.stderr);
	const payload = JSON.parse(plan.stdout);
	assert.equal(payload.plan, "converge");
	assert.deepEqual(payload.armedKinds, ["plugin"], "只有未核销的 plugin 臂需要先核销");
	assert.equal(payload.carrierState, "verified");
	assert.equal(payload.pluginState, "armed");
	// workflow 需要的 env：armed kinds 供核销步骤使用。
	assert.match(fs.readFileSync(envFile, "utf8"), /^RECOVERY_ARMED_KINDS=plugin$/m);

	// 负例 1：registry 字节与 arm.sri 不符 → 拒绝自动核销（不得把身份漂移当已发布）。
	const drifted = recoveryFixture(t);
	assert.equal(recordArm(drifted, "carrier").status, 0);
	assert.equal(recordVerified(drifted, "carrier").status, 0);
	assert.equal(recordArm(drifted, "plugin").status, 0);
	makePluginVisible(drifted);
	registerRemoteTag(drifted);
	const driftState = JSON.parse(fs.readFileSync(drifted.stateFile, "utf8"));
	driftState.npm.metadata["3.2.4-alpha.2"].dist.integrity = fixtureIntegrity("drifted-plugin");
	fs.writeFileSync(drifted.stateFile, `${JSON.stringify(driftState, null, 2)}\n`);
	const driftPlan = gateCli(drifted, [
		"recovery-plan", "--policy", drifted.policyFile, "--tag", RECOVERY_TAG, "--action", "converge",
		"--root", drifted.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(driftPlan.status, 1);
	assert.ok(JSON.parse(driftPlan.stdout).reasons.some((entry) => entry.code === "artifact-identity-mismatch"));

	// 负例 2：plugin armed 但不可见（state=partial-carrier）→ converge 冻结；resume/terminate 也拒。
	const hidden = recoveryFixture(t);
	assert.equal(recordArm(hidden, "carrier").status, 0);
	assert.equal(recordVerified(hidden, "carrier").status, 0);
	assert.equal(recordArm(hidden, "plugin").status, 0);
	registerRemoteTag(hidden);
	for (const action of ["converge", "resume-plugin", "terminate"]) {
		const blocked = gateCli(hidden, [
			"recovery-plan", "--policy", hidden.policyFile, "--tag", RECOVERY_TAG, "--action", action,
			"--evidence", writeRecoveryEvidence(hidden), "--root", hidden.root, "--adapters", FAKE_ADAPTERS, "--json",
		]);
		assert.equal(blocked.status, 1, `${action} 必须冻结`);
		const codes = JSON.parse(blocked.stdout).reasons.map((entry) => entry.code);
		assert.ok(codes.some((code) => ["arm-unsettled", "recovery-not-fully-visible"].includes(code)), `${action}: ${JSON.stringify(codes)}`);
	}

	// 负例 3：即便双包可见，resume 也绝不能在有 plugin armed 时补发（只能走 converge）。
	const visibleArmed = recoveryFixture(t);
	assert.equal(recordArm(visibleArmed, "carrier").status, 0);
	assert.equal(recordVerified(visibleArmed, "carrier").status, 0);
	assert.equal(recordArm(visibleArmed, "plugin").status, 0);
	makePluginVisible(visibleArmed);
	registerRemoteTag(visibleArmed);
	const resumeBlocked = gateCli(visibleArmed, [
		"recovery-plan", "--policy", visibleArmed.policyFile, "--tag", RECOVERY_TAG, "--action", "resume-plugin",
		"--evidence", writeRecoveryEvidence(visibleArmed), "--root", visibleArmed.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(resumeBlocked.status, 1);
	assert.ok(JSON.parse(resumeBlocked.stdout).reasons.some((entry) => entry.code === "arm-unsettled"));

	// 核销插件后（registry SRI == arm.sri）→ converge 授权与 repair 正常，且零 publish。
	const verifiedPlugin = gateCli(fixture, [
		"record-verified", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--kind", "plugin",
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--run-id", "48336014969", "--json",
	]);
	assert.equal(verifiedPlugin.status, 0, verifiedPlugin.stdout + verifiedPlugin.stderr);
	const sink = createWriteSink({ policyFile: fixture.policyFile, callsFile: fixture.callsFile });
	const converge = gateCli(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--converge",
		"--operator", "ops", "--reason", "plugin was already published but unverified when the run died",
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	]);
	assert.equal(converge.status, 0, converge.stdout + converge.stderr);
	const repair = gateCli(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", RECOVERY_TAG, "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--mode", "repair", "--json"]);
	assert.equal(repair.status, 0, repair.stdout + repair.stderr);
	assert.equal(JSON.parse(repair.stdout).repair, true);
	assert.deepEqual(sink.writes(), [], "P1-1 修复路径不得有任何 npm 写");
});
