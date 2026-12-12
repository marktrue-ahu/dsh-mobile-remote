// 发布政策纯判定测试（issue #43 / 设计稿 §11.1、§11.2）。
//
// 直接 import tools/lib/release-policy.mjs：零网络、零文件、确定性。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	INTENT_STATUSES,
	OPEN_INTENT_STATUSES,
	PUBLISH_STATES,
	VISIBILITY_STATES,
	appDistTagDecision,
	applyReleaseIntent,
	assertNewBuild,
	channelDistTagDecision,
	assertNoOpenReleaseIntents,
	assertReleaseMetaSources,
	assertWatermarkNotRegressed,
	classifyPublishState,
	classifyRegistryVisibility,
	compareSemver,
	computePublishedFrontier,
	frontierInputFromCarriers,
	intentStatusTransitionAllowed,
	latestDistTagDecision,
	markReleaseIntent,
	openReleaseIntents,
	parseBuildPolicy,
	parseCarrierVersion,
	reconcileUnknownReleaseIntent,
	parseReleaseTag,
	releaseChannel,
	parseSemver,
	serializeBuildPolicy,
	validateBuildPolicy,
	verifyDistTagsAfterPublish,
} from "../tools/lib/release-policy.mjs";

const PACKAGE_NAME = "@marktrue/dsh-mobile-remote";

/** 生成合法形状的 npm integrity（sha512-<86 base64 字符>==），互不相同。 */
let integritySeq = 0;
function integrity(seed = "") {
	integritySeq += 1;
	const body = `${seed}${String(integritySeq).padStart(4, "0")}`.padEnd(86, "A").slice(0, 86);
	return `sha512-${body}==`;
}
const LEGACY_TAGS = [
	"v3.2.1-alpha.1", "v3.2.1-alpha.2", "v3.2.1-alpha.3", "v3.2.1-rc.1",
	"v3.2.2-alpha.1", "v3.2.2-rc.1", "v3.2.3-alpha.1", "v3.2.3-rc.1",
];
const LEGACY_CARRIERS = [
	{ version: "3.2.1-alpha.1-app", integrity: integrity("a"), appBuild: 24 },
	{ version: "3.2.1-alpha.2-app", integrity: integrity("b"), appBuild: 24 },
	{ version: "3.2.1-alpha.3-app", integrity: integrity("c"), appBuild: 25 },
	{ version: "3.2.1-rc.1-app", integrity: integrity("d"), appBuild: 26 },
	{ version: "3.2.2-alpha.1-app", integrity: integrity("e"), appBuild: 26 },
	{ version: "3.2.2-rc.1-app", integrity: integrity("f"), appBuild: 27 },
	{ version: "3.2.3-alpha.1-app", integrity: integrity("g"), appBuild: 27 },
	{ version: "3.2.3-rc.1-app", integrity: integrity("h"), appBuild: 28 },
];
const POLICY = {
	schema: 1,
	watermark: 32,
	legacyTags: LEGACY_TAGS,
	legacyCarriers: LEGACY_CARRIERS,
	updatedAt: "2026-11-02",
	intents: [],
};

function policyWith(overrides = {}) {
	return { ...POLICY, ...overrides };
}

// ── 基础解析 ────────────────────────────────────────────────────────────────────────

test("semver compare: prerelease ordering, numeric identifiers and stable > prerelease", () => {
	assert.equal(compareSemver("3.2.4", "3.2.4-rc.1"), 1);
	assert.equal(compareSemver("3.2.4-rc.1", "3.2.4"), -1);
	assert.equal(compareSemver("3.2.4-alpha.10", "3.2.4-alpha.9"), 1);
	assert.equal(compareSemver("3.2.4-alpha.2", "3.2.4-alpha.10"), -1);
	assert.equal(compareSemver("3.2.4", "3.2.4"), 0);
	assert.equal(compareSemver("3.2.3", "3.2.4-rc.1"), -1);
	assert.equal(compareSemver("3.2.4-alpha.1", "3.2.4-beta.1"), -1);
});

test("release tag parsing: alpha/rc/stable and unsupported prerelease", () => {
	assert.deepEqual(parseReleaseTag("v3.2.4-alpha.2"), {
		tag: "v3.2.4-alpha.2", pluginVersion: "3.2.4-alpha.2", core: "3.2.4", kind: "alpha", prerelease: "alpha.2",
	});
	assert.equal(parseReleaseTag("v3.2.4-rc.1").kind, "rc");
	assert.equal(parseReleaseTag("v3.2.4").kind, "stable");
	assert.equal(parseReleaseTag("v3.2.4-beta.1").kind, "prerelease-other");
	assert.equal(releaseChannel("v3.2.4-beta.1"), null);
	assert.equal(parseReleaseTag("3.2.4"), null);
	assert.equal(parseReleaseTag("v3.2.4-app"), null);
});

test("carrier version pairs by stripping exactly the trailing -app (never raw compare)", () => {
	assert.equal(parseCarrierVersion("3.2.4-alpha.10-app").pluginVersion, "3.2.4-alpha.10");
	assert.equal(parseCarrierVersion("3.2.4-app").pluginVersion, "3.2.4");
	assert.equal(parseCarrierVersion("3.2.4-app-extra"), null);
});

// ── build-policy schema ─────────────────────────────────────────────────────────────

test("build policy: valid seed parses; serialize round-trips", () => {
	const parsed = parseBuildPolicy(serializeBuildPolicy(POLICY));
	assert.equal(parsed.ok, true);
	assert.equal(parsed.policy.watermark, 32);
	assert.equal(parsed.policy.legacyTags.length, 8);
	assert.equal(parsed.policy.legacyCarriers.length, 8);
});

test("build policy fail-closed: invalid JSON / schema / watermark / legacy entries", () => {
	assert.equal(parseBuildPolicy("{").ok, false);
	assert.equal(validateBuildPolicy({ ...POLICY, schema: 2 }).ok, false);
	assert.equal(validateBuildPolicy({ ...POLICY, watermark: 0 }).ok, false);
	assert.equal(validateBuildPolicy({ ...POLICY, watermark: "32" }).ok, false);
	assert.equal(validateBuildPolicy({ ...POLICY, legacyTags: ["v3.2.4-alpha.1", "v3.2.4-alpha.1"] }).ok, false);
	assert.equal(validateBuildPolicy({ ...POLICY, legacyCarriers: [{ version: "3.2.1-alpha.1-app", integrity: "sha512-x", appBuild: 24 }] }).ok, false);
	assert.equal(validateBuildPolicy({ ...POLICY, legacyCarriers: [LEGACY_CARRIERS[0], LEGACY_CARRIERS[0]] }).ok, false);
	assert.equal(validateBuildPolicy({ ...POLICY, intents: [{ tag: "v-bad" }] }).ok, false);
});

test("dual release-meta sources: both required, same SHA and byte-identical content", () => {
	const content = serializeBuildPolicy(POLICY);
	const ok = assertReleaseMetaSources({
		origin: { sha: "aaa", content },
		github: { sha: "aaa", content },
	});
	assert.equal(ok.ok, true);
	assert.equal(assertReleaseMetaSources({ origin: { sha: "aaa", content }, github: {} }).ok, false, "github 缺失必须 fail-closed");
	const divergedSha = assertReleaseMetaSources({ origin: { sha: "aaa", content }, github: { sha: "bbb", content } });
	assert.equal(divergedSha.ok, false);
	assert.equal(divergedSha.reasons[0].code, "release-meta-diverged");
	const divergedContent = assertReleaseMetaSources({ origin: { sha: "aaa", content }, github: { sha: "aaa", content: "{}\n" } });
	assert.equal(divergedContent.ok, false, "内容逐字节不一致必须 fail-closed");
});

test("watermark only rises", () => {
	assert.equal(assertWatermarkNotRegressed(32, 32).ok, true);
	assert.equal(assertWatermarkNotRegressed(32, 40).ok, true);
	const regressed = assertWatermarkNotRegressed(40, 32);
	assert.equal(regressed.ok, false);
	assert.equal(regressed.reasons[0].code, "build-policy-watermark-regressed");
});

// ── 发布前沿 ────────────────────────────────────────────────────────────────────────

test("frontier: max of new carrier appVersion and verified legacy appBuild; legacy entries verified by integrity", () => {
	const publishedCarriers = [
		{ version: "3.2.1-alpha.1-app", integrity: LEGACY_CARRIERS[0].integrity }, // legacy，缺 appVersion
		{ version: "3.2.1-alpha.2-app", integrity: LEGACY_CARRIERS[1].integrity },
		{ version: "3.2.1-alpha.3-app", integrity: LEGACY_CARRIERS[2].integrity },
		{ version: "3.2.1-rc.1-app", integrity: LEGACY_CARRIERS[3].integrity, appVersion: "3.2.1+26" },
		{ version: "3.2.2-alpha.1-app", integrity: LEGACY_CARRIERS[4].integrity, appVersion: "3.2.2+26" },
		{ version: "3.2.2-rc.1-app", integrity: LEGACY_CARRIERS[5].integrity, appVersion: "3.2.2+27" },
		{ version: "3.2.3-alpha.1-app", integrity: LEGACY_CARRIERS[6].integrity, appVersion: "3.2.3+27" },
		{ version: "3.2.3-rc.1-app", integrity: LEGACY_CARRIERS[7].integrity, appVersion: "3.2.3+28" },
		{ version: "3.2.4-alpha.1-app", integrity: integrity("j"), appVersion: "3.2.4+33" },
	];
	const input = frontierInputFromCarriers(publishedCarriers);
	const result = computePublishedFrontier({ ...input, legacyCarriers: LEGACY_CARRIERS });
	assert.equal(result.ok, true);
	assert.equal(result.frontier, 33);
	assert.equal(result.entries.length, 9);
});

test("frontier fail-closed: unregistered carrier missing appVersion; registered legacy integrity/appVersion mismatch", () => {
	const missing = computePublishedFrontier({
		newCarrierAppVersions: [{ version: "3.2.4-alpha.1-app", appVersion: null }],
		legacyCarriers: LEGACY_CARRIERS,
	});
	assert.equal(missing.ok, false);
	assert.ok(missing.reasons.some((item) => item.code === "carrier-app-version-missing"));

	const integrityMismatch = computePublishedFrontier({
		newCarrierAppVersions: [{ version: "3.2.1-alpha.1-app", appVersion: null, integrity: integrity("evil") }],
		legacyCarriers: LEGACY_CARRIERS,
	});
	assert.equal(integrityMismatch.ok, false);
	assert.ok(integrityMismatch.reasons.some((item) => item.code === "legacy-carrier-integrity-mismatch"));

	const buildMismatch = computePublishedFrontier({
		newCarrierAppVersions: [{ version: "3.2.3-rc.1-app", appVersion: "3.2.3+99", integrity: LEGACY_CARRIERS[7].integrity }],
		legacyCarriers: LEGACY_CARRIERS,
	});
	assert.equal(buildMismatch.ok, false);
	assert.ok(buildMismatch.reasons.some((item) => item.code === "legacy-carrier-build-mismatch"));

	const unverified = computePublishedFrontier({
		newCarrierAppVersions: [],
		legacyCarriers: LEGACY_CARRIERS,
	});
	assert.equal(unverified.ok, false, "登记了但 npm 未返回的 legacy carrier 不能静默忽略");
});

// ── build 校验（CI） ───────────────────────────────────────────────────────────────

test("build check: fresh publish must exceed watermark and published frontier", () => {
	assert.equal(assertNewBuild({ build: 33, watermark: 32, frontier: 32 }).ok, true);
	const watermark = assertNewBuild({ build: 32, watermark: 32, frontier: 0 });
	assert.equal(watermark.ok, false);
	assert.ok(watermark.reasons.some((item) => item.code === "build-not-above-watermark"));
	const frontier = assertNewBuild({ build: 33, watermark: 32, frontier: 34 });
	assert.equal(frontier.ok, false);
	assert.ok(frontier.reasons.some((item) => item.code === "build-not-above-published-frontier"));
	// A（33）先打 tag、B（34）后打 tag 但未发布：A 可发布；B 先发布后 A 因 33<34 被拒（上面 frontier=34）。
	assert.equal(assertNewBuild({ build: 34, watermark: 32, frontier: 33 }).ok, true);
});

test("build check: fully-published rerun skips build validation (old alpha.1 after alpha.2)", () => {
	const result = assertNewBuild({ build: 24, watermark: 32, frontier: 40, fullyPublished: true });
	assert.equal(result.ok, true);
	assert.equal(result.skipped, true);
});

test("build check: partial recovery excludes own carrier but rejects newer published frontier", () => {
	// 自己 carrier build 33 已发布，其它已发布前沿 32 → 允许完成会话。
	const ok = assertNewBuild({ build: 33, watermark: 32, frontier: 32, partialOwnCarrierBuild: 33 });
	assert.equal(ok.ok, true);
	assert.equal(ok.partial, true);
	// 自身 carrier 记录的 build 与 tag build 不一致 → fail-closed。
	const mismatch = assertNewBuild({ build: 33, watermark: 32, frontier: 32, partialOwnCarrierBuild: 32 });
	assert.equal(mismatch.ok, false);
	// B（34）已发布后，A（33）不允许借恢复把通道回退。
	const expired = assertNewBuild({ build: 33, watermark: 32, frontier: 34, partialOwnCarrierBuild: 33 });
	assert.equal(expired.ok, false);
	// tag 落入 legacy 白名单不得作为新发布。
	const legacy = assertNewBuild({ build: 33, watermark: 32, frontier: 0, legacyTag: true });
	assert.equal(legacy.ok, false);
	assert.ok(legacy.reasons.some((item) => item.code === "tag-in-legacy-whitelist"));
});

// ── 已发布状态 ──────────────────────────────────────────────────────────────────────

test("publish state classification precedes dynamic channel guards", () => {
	assert.equal(classifyPublishState(false, false), PUBLISH_STATES.FRESH);
	assert.equal(classifyPublishState(false, true), PUBLISH_STATES.PARTIAL_CARRIER);
	assert.equal(classifyPublishState(true, true), PUBLISH_STATES.FULLY_PUBLISHED);
	assert.equal(classifyPublishState(true, false), PUBLISH_STATES.PARTIAL_PLUGIN);
});

// ── app 指针（配对插件版本比较）────────────────────────────────────────────────────

test("app decision: compare paired plugin versions after stripping -app", () => {
	assert.equal(appDistTagDecision(null, "3.2.4-alpha.1-app").action, "move");
	assert.equal(appDistTagDecision("3.2.4-alpha.9-app", "3.2.4-alpha.10-app").action, "move", "alpha.10 > alpha.9（数字序）");
	assert.equal(appDistTagDecision("3.2.4-alpha.10-app", "3.2.4-alpha.9-app").action, "keep", "不得回退");
	assert.equal(appDistTagDecision("3.2.4-rc.1-app", "3.2.4-app").action, "move", "stable 3.2.4 > rc.1");
	assert.equal(appDistTagDecision("3.2.4-app", "3.2.4-rc.1-app").action, "keep", "rc 不得把 stable 回退");
	assert.equal(appDistTagDecision("3.2.3-rc.1-app", "3.2.4-alpha.1-app").action, "move", "更高 core 前进");
	assert.equal(appDistTagDecision("3.2.4-alpha.1-app", "3.2.4-alpha.1-app").action, "keep");
	assert.equal(appDistTagDecision("3.2.4-alpha.1", "3.2.4-alpha.2-app").action, "manual", "app 指向非 carrier → 人工");
	assert.equal(appDistTagDecision("3.2.4-alpha.2-app", "not-a-carrier").action, "manual");
});

test("latest decision: only stable advances; prerelease never moves it", () => {
	assert.equal(latestDistTagDecision("3.2.4-alpha.1", "3.2.3-rc.1").action, "keep");
	assert.equal(latestDistTagDecision("3.2.4-rc.1", "3.2.3-rc.1").action, "keep");
	assert.equal(latestDistTagDecision("3.2.3", "3.2.3-rc.1").action, "move", "首个 stable 前进 latest");
	assert.equal(latestDistTagDecision("3.2.3", "3.2.3").action, "keep");
	assert.equal(latestDistTagDecision("3.2.3", "3.2.4").action, "keep", "旧 stable 不得回退 latest");
	const manual = latestDistTagDecision("3.2.3", "3.2.3-app");
	assert.equal(manual.action, "manual");
});

test("post-publish dist-tags: old fully-published tag rerun does not require current channel equality or move pointers", () => {
	// alpha.2 已发布后重跑 alpha.1：alpha 通道现在指向 alpha.2，app 指向 alpha.2-app。
	const rerun = verifyDistTagsAfterPublish({
		state: PUBLISH_STATES.FULLY_PUBLISHED,
		pluginTag: "alpha",
		pluginVersion: "3.2.4-alpha.1",
		channelCurrent: "3.2.4-alpha.2",
		candidateCarrierVersion: "3.2.4-alpha.1-app",
		appDecision: "keep",
		appCurrent: "3.2.4-alpha.2-app",
		latestDecision: "keep",
		latestBefore: "3.2.3-rc.1",
		latestNow: "3.2.3-rc.1",
	});
	assert.equal(rerun.ok, true);
	// app 被回退到更旧 carrier → fail。
	const rolledBack = verifyDistTagsAfterPublish({
		state: PUBLISH_STATES.FULLY_PUBLISHED,
		pluginVersion: "3.2.4-alpha.1",
		candidateCarrierVersion: "3.2.4-alpha.1-app",
		appDecision: "keep",
		appCurrent: "3.2.3-rc.1-app",
		latestDecision: "keep",
		latestBefore: "3.2.3-rc.1",
		latestNow: "3.2.3-rc.1",
	});
	assert.equal(rolledBack.ok, false);
});

test("post-publish dist-tags: fresh move/latest rules are verified", () => {
	const fresh = verifyDistTagsAfterPublish({
		state: PUBLISH_STATES.FRESH,
		pluginTag: "alpha",
		pluginVersion: "3.2.4-alpha.1",
		channelCurrent: "3.2.4-alpha.1",
		candidateCarrierVersion: "3.2.4-alpha.1-app",
		appDecision: "move",
		appBefore: "3.2.3-rc.1-app",
		appCurrent: "3.2.4-alpha.1-app",
		latestDecision: "keep",
		latestBefore: "3.2.3-rc.1",
		latestNow: "3.2.3-rc.1",
	});
	assert.equal(fresh.ok, true);

	const channel = verifyDistTagsAfterPublish({
		state: PUBLISH_STATES.FRESH, pluginTag: "alpha", pluginVersion: "3.2.4-alpha.1",
		channelCurrent: "3.2.4-alpha.0", candidateCarrierVersion: "3.2.4-alpha.1-app",
		appDecision: "move", appCurrent: "3.2.4-alpha.1-app",
		latestDecision: "keep", latestBefore: "3.2.3-rc.1", latestNow: "3.2.3-rc.1",
	});
	assert.equal(channel.ok, false, "通道未指向本次版本必须失败");

	const latestMovedByPrerelease = verifyDistTagsAfterPublish({
		state: PUBLISH_STATES.FRESH, pluginTag: "alpha", pluginVersion: "3.2.4-alpha.1",
		channelCurrent: "3.2.4-alpha.1", candidateCarrierVersion: "3.2.4-alpha.1-app",
		appDecision: "move", appCurrent: "3.2.4-alpha.1-app",
		latestDecision: "keep", latestBefore: "3.2.3-rc.1", latestNow: "3.2.4-alpha.1",
	});
	assert.equal(latestMovedByPrerelease.ok, false, "预发布移动 latest 必须失败");

	const stableMove = verifyDistTagsAfterPublish({
		state: PUBLISH_STATES.FRESH, pluginTag: "latest", pluginVersion: "3.2.4",
		channelCurrent: "3.2.3-rc.1", candidateCarrierVersion: "3.2.4-app",
		appDecision: "move", appCurrent: "3.2.4-app",
		latestDecision: "move", latestBefore: "3.2.3-rc.1", latestNow: "3.2.4",
	});
	assert.equal(stableMove.ok, true);
});

// ── 发布意图 / unknown ─────────────────────────────────────────────────────────────

test("release intents: submitted blocks other tags, allows resuming same tag; unknown blocks everything", () => {
	let policy = policyWith();
	const submitted = applyReleaseIntent(policy, {
		tag: "v3.2.4-alpha.1", pluginVersion: "3.2.4-alpha.1", carrierVersion: "3.2.4-alpha.1-app", build: 33,
	});
	assert.equal(submitted.ok, true);
	assert.equal(submitted.changed, true);
	policy = submitted.policy;
	assert.equal(openReleaseIntents(policy).length, 1);
	assert.equal(assertNoOpenReleaseIntents(policy).ok, false, "其它分配必须被阻断");
	assert.equal(assertNoOpenReleaseIntents(policy, { tag: "v3.2.4-alpha.1" }).ok, true, "同 tag 续跑允许");

	// 同内容幂等；不同内容冲突。
	const identical = applyReleaseIntent(policy, {
		tag: "v3.2.4-alpha.1", pluginVersion: "3.2.4-alpha.1", carrierVersion: "3.2.4-alpha.1-app", build: 33,
	});
	assert.equal(identical.ok, true);
	assert.equal(identical.changed, false);
	const conflict = applyReleaseIntent(policy, {
		tag: "v3.2.4-alpha.1", pluginVersion: "3.2.4-alpha.1", carrierVersion: "3.2.4-alpha.1-app", build: 34,
	});
	assert.equal(conflict.ok, false);

	const unknown = markReleaseIntent(policy, { tag: "v3.2.4-alpha.1", status: "unknown" });
	assert.equal(unknown.ok, true);
	assert.equal(assertNoOpenReleaseIntents(unknown.policy, { tag: "v3.2.4-alpha.1" }).ok, false, "unknown 连自身重跑也阻断，必须人工恢复");
	const published = markReleaseIntent(unknown.policy, { tag: "v3.2.4-alpha.1", status: "published" });
	assert.equal(published.ok, true);
	assert.equal(openReleaseIntents(published.policy).length, 0);
	const duplicate = applyReleaseIntent(published.policy, {
		tag: "v3.2.4-alpha.1", pluginVersion: "3.2.4-alpha.1", carrierVersion: "3.2.4-alpha.1-app", build: 33,
	});
	assert.equal(duplicate.ok, false, "已 published 的 tag 不得重复发布会话");
});


// ── 复审补充（task-17）──────────────────────────────────────────────────────────────

test("n4: semantic versions reject leading zeros (core and numeric prerelease)", () => {
	assert.equal(parseSemver("3.02.4"), null);
	assert.equal(parseSemver("3.2.4-alpha.01"), null);
	assert.ok(parseSemver("3.2.4-alpha.0") !== null, "数字 0 是合法标识");
	assert.ok(parseSemver("3.2.4-alpha.0.0") !== null);
	assert.ok(parseSemver("03.2.4") === null);
	assert.ok(parseSemver("3.2.4-alpha.10") !== null);
	assert.equal(compareSemver("3.2.4-alpha.9", "3.2.4-alpha.10"), -1);
});

test("channel anti-rollback: compare candidate plugin version to current alpha/rc channel dist-tag", () => {
	assert.equal(channelDistTagDecision("3.2.4-alpha.2", null).action, "move");
	assert.equal(channelDistTagDecision("3.2.4-alpha.2", "3.2.4-alpha.1").action, "move");
	assert.equal(channelDistTagDecision("3.2.4-alpha.2", "3.2.4-alpha.2").action, "keep");
	assert.equal(channelDistTagDecision("3.2.4-alpha.2", "3.2.4-alpha.3").action, "staging");
	assert.equal(channelDistTagDecision("3.2.4-rc.1", "3.2.4-rc.2").action, "staging");
	assert.equal(channelDistTagDecision("3.2.4-alpha.10", "3.2.4-alpha.9").action, "move");
	assert.equal(channelDistTagDecision("3.2.4-alpha.2", "garbage").action, "manual");
	assert.equal(channelDistTagDecision("not-a-version", "3.2.4-alpha.1").action, "manual");
});

test("post-publish channel check: staging keeps channel unchanged; keep/move require channel == candidate", () => {
	const staging = verifyDistTagsAfterPublish({
		state: PUBLISH_STATES.PARTIAL_CARRIER,
		pluginTag: "alpha",
		pluginVersion: "3.2.4-alpha.2",
		channelCurrent: "3.2.4-alpha.3",
		channelDecision: "staging",
		channelBefore: "3.2.4-alpha.3",
		candidateCarrierVersion: "3.2.4-alpha.2-app",
		appDecision: "keep",
		appBefore: "3.2.4-alpha.3-app",
		appCurrent: "3.2.4-alpha.3-app",
		latestDecision: "keep",
		latestBefore: "3.2.3-rc.1",
		latestNow: "3.2.3-rc.1",
	});
	assert.equal(staging.ok, true, JSON.stringify(staging.reasons));

	const rolledChannel = verifyDistTagsAfterPublish({
		state: PUBLISH_STATES.FRESH,
		pluginTag: "alpha",
		pluginVersion: "3.2.4-alpha.2",
		channelCurrent: "3.2.4-alpha.2",
		channelDecision: "staging",
		channelBefore: "3.2.4-alpha.3",
		candidateCarrierVersion: "3.2.4-alpha.2-app",
		appDecision: "move",
		appCurrent: "3.2.4-alpha.2-app",
		latestDecision: "keep",
		latestBefore: "3.2.3-rc.1",
		latestNow: "3.2.3-rc.1",
	});
	assert.equal(rolledChannel.ok, false);
	assert.ok(rolledChannel.reasons.some((item) => item.code === "channel-not-preserved"));

	const keepDecision = verifyDistTagsAfterPublish({
		state: PUBLISH_STATES.FRESH,
		pluginTag: "alpha",
		pluginVersion: "3.2.4-alpha.2",
		channelCurrent: "3.2.4-alpha.2",
		channelDecision: "keep",
		candidateCarrierVersion: "3.2.4-alpha.2-app",
		appDecision: "move",
		appCurrent: "3.2.4-alpha.2-app",
		latestDecision: "keep",
		latestBefore: "3.2.3-rc.1",
		latestNow: "3.2.3-rc.1",
	});
	assert.equal(keepDecision.ok, true);
});

test("m6: markReleaseIntent refuses to create an intent for an unknown tag", () => {
	const result = markReleaseIntent(policyWith(), { tag: "v3.2.4-alpha.9", status: "published" });
	assert.equal(result.ok, false);
	assert.ok(result.reasons.some((item) => item.code === "release-intent-missing"));
});

// ── 半发布状态与状态迁移矩阵（issue #219 P0-2）────────────────────────────────────────

const HALF_TAG = "v3.2.4-alpha.2";
const HALF_INTENT = {
	tag: HALF_TAG,
	pluginVersion: "3.2.4-alpha.2",
	carrierVersion: "3.2.4-alpha.2-app",
	build: 33,
	integrity: integrity("half"),
};

function intentInput(overrides = {}) {
	return { ...HALF_INTENT, ...overrides };
}

test("intent status matrix: submitted→carrier-published→published, half state resumes same tag", () => {
	let policy = policyWith();
	assert.deepEqual([...OPEN_INTENT_STATUSES].sort(), ["carrier-published", "publishing", "submitted", "unknown"]);
	assert.deepEqual([...INTENT_STATUSES].sort(), ["carrier-published", "failed", "published", "publishing", "submitted", "unknown"]);

	const submitted = applyReleaseIntent(policy, intentInput());
	assert.equal(submitted.ok, true, JSON.stringify(submitted.reasons));
	policy = submitted.policy;

	// 载体可见、插件未发布：写入半发布状态（不再把整条 intent 判成终态）。
	const half = markReleaseIntent(policy, { tag: HALF_TAG, status: "carrier-published", note: "carrier visible" });
	assert.equal(half.ok, true, JSON.stringify(half.reasons));
	assert.equal(half.changed, true);
	policy = half.policy;
	assert.equal(policy.intents.at(-1).status, "carrier-published");
	assert.equal(openReleaseIntents(policy).length, 1, "半发布仍是未关闭意图（阻断其它发布）");

	// 同一 tag 可直接续跑，无需 revert 台账；其它 tag 仍被阻断。
	assert.equal(assertNoOpenReleaseIntents(policy, { tag: HALF_TAG }).ok, true, "carrier-published 同 tag 续跑允许");
	assert.equal(assertNoOpenReleaseIntents(policy, { tag: "v3.2.4-alpha.3" }).ok, false, "其它 tag 必须阻断");
	// 重建产物字节可能不同：record-intent --resume 的幂等语义（同 tag/plugin/carrier/build）允许续跑。
	const resumed = applyReleaseIntent(policy, intentInput());
	assert.equal(resumed.ok, true, JSON.stringify(resumed.reasons));
	assert.equal(resumed.changed, false, "同一会话内容一致时幂等");

	const published = markReleaseIntent(policy, { tag: HALF_TAG, status: "published", integrity: integrity("registry") });
	assert.equal(published.ok, true, JSON.stringify(published.reasons));
	assert.equal(published.policy.intents.at(-1).status, "published");
	assert.equal(openReleaseIntents(published.policy).length, 0);
});

test("intent status matrix: illegal transitions rejected; terminal states are final", () => {
	// 终态不可再迁移。
	const publishedPolicy = policyWith({
		intents: [{ ...HALF_INTENT, status: "published" }],
	});
	for (const status of ["failed", "unknown", "carrier-published"]) {
		const result = markReleaseIntent(publishedPolicy, { tag: HALF_TAG, status });
		assert.equal(result.ok, false, `published -> ${status} 必须拒绝`);
		assert.ok(result.reasons.some((item) => item.code === "release-intent-transition-invalid"), JSON.stringify(result.reasons));
	}
	const failedPolicy = policyWith({ intents: [{ ...HALF_INTENT, status: "failed" }] });
	assert.equal(markReleaseIntent(failedPolicy, { tag: HALF_TAG, status: "published" }).ok, false, "failed -> published 必须拒绝");
	assert.equal(markReleaseIntent(failedPolicy, { tag: HALF_TAG, status: "carrier-published" }).ok, false, "failed -> carrier-published 必须拒绝");

	// 只有 publishing（明确的 publish 拒绝/未接受）允许回到 submitted；其它状态不能借此重置。
	const halfPolicy = policyWith({ intents: [{ ...HALF_INTENT, status: "carrier-published" }] });
	const backToSubmitted = markReleaseIntent(halfPolicy, { tag: HALF_TAG, status: "submitted" });
	assert.equal(backToSubmitted.ok, false);
	assert.ok(backToSubmitted.reasons.some((item) => item.code === "release-intent-transition-invalid"), JSON.stringify(backToSubmitted.reasons));
	assert.equal(intentStatusTransitionAllowed("carrier-published", "submitted"), false);
	assert.equal(intentStatusTransitionAllowed("publishing", "submitted"), true, "明确拒绝后允许重试");

	// issue #219 P1：attempt 标记 publishing 的迁移路径。
	assert.equal(intentStatusTransitionAllowed("submitted", "publishing"), true);
	assert.equal(intentStatusTransitionAllowed("publishing", "carrier-published"), true);
	assert.equal(intentStatusTransitionAllowed("publishing", "unknown"), true);
	assert.equal(intentStatusTransitionAllowed("publishing", "published"), true);
	assert.equal(intentStatusTransitionAllowed("carrier-published", "publishing"), true, "插件 publish 前也写 attempt 标记");
	const publishingPolicy = policyWith({ intents: [{ ...HALF_INTENT, status: "publishing" }] });
	assert.equal(markReleaseIntent(publishingPolicy, { tag: HALF_TAG, status: "submitted" }).ok, true, "publishing → submitted（明确拒绝）");
	assert.equal(markReleaseIntent(publishingPolicy, { tag: HALF_TAG, status: "carrier-published" }).ok, true, "publishing → carrier-published");
	assert.equal(markReleaseIntent(publishingPolicy, { tag: HALF_TAG, status: "published" }).ok, true, "publishing → published（fully-visible 恢复）");
	assert.equal(intentStatusTransitionAllowed("carrier-published", "published"), true);
	assert.equal(intentStatusTransitionAllowed("carrier-published", "failed"), true);
	assert.equal(intentStatusTransitionAllowed("unknown", "carrier-published"), true, "显式 resume 的半发布路径");
	assert.equal(intentStatusTransitionAllowed("published", "failed"), false);

	// 同状态是幂等 no-op（重跑安全）。
	const noop = markReleaseIntent(halfPolicy, { tag: HALF_TAG, status: "carrier-published" });
	assert.equal(noop.ok, true);
	assert.equal(noop.changed, false);
});

test("old ledger compatibility: legacy intent statuses still parse and follow legacy transitions", () => {
	const legacy = policyWith({
		intents: [
			{ ...HALF_INTENT, tag: "v3.2.3-alpha.1", pluginVersion: "3.2.3-alpha.1", carrierVersion: "3.2.3-alpha.1-app", status: "published" },
			{ ...HALF_INTENT, tag: "v3.2.3-rc.1", pluginVersion: "3.2.3-rc.1", carrierVersion: "3.2.3-rc.1-app", status: "failed" },
			{ ...HALF_INTENT, status: "unknown" },
		],
	});
	const parsed = parseBuildPolicy(serializeBuildPolicy(legacy));
	assert.equal(parsed.ok, true, JSON.stringify(parsed.reasons));
	assert.equal(parsed.policy.intents.length, 3);
	// 旧台账 unknown 仍可用既有路径收敛（unknown -> published / failed）。
	const viaPublished = markReleaseIntent(parsed.policy, { tag: HALF_TAG, status: "published" });
	assert.equal(viaPublished.ok, true, JSON.stringify(viaPublished.reasons));
	const viaFailed = markReleaseIntent(parsed.policy, { tag: HALF_TAG, status: "failed" });
	assert.equal(viaFailed.ok, true, JSON.stringify(viaFailed.reasons));
	// 旧台账 submitted 也可以直接 published（兼容旧成功路径）。
	const submittedLegacy = policyWith({ intents: [{ ...HALF_INTENT, status: "submitted" }] });
	assert.equal(markReleaseIntent(submittedLegacy, { tag: HALF_TAG, status: "published" }).ok, true);
});

test("resumeUnknown is explicit, reason-bound and only unlocks the same tag", () => {
	const policy = policyWith({ intents: [{ ...HALF_INTENT, status: "unknown" }] });
	assert.equal(assertNoOpenReleaseIntents(policy, { tag: HALF_TAG }).ok, false, "默认 unknown 连同一 tag 也阻断");
	assert.equal(assertNoOpenReleaseIntents(policy, { tag: HALF_TAG, resumeUnknown: true }).ok, true, "显式 resume_unknown 放行同一 tag");
	assert.equal(assertNoOpenReleaseIntents(policy, { tag: "v3.2.4-alpha.3", resumeUnknown: true }).ok, false, "resume 不得放行其它 tag");
	// 半发布不需要 resume_unknown；它本身允许同 tag 续跑。
	const halfPolicy = policyWith({ intents: [{ ...HALF_INTENT, status: "carrier-published" }] });
	assert.equal(assertNoOpenReleaseIntents(halfPolicy, { tag: HALF_TAG }).ok, true);
	// publishing 等同 unknown：同 tag 也不得自动 resume 重发。
	const publishingPolicy = policyWith({ intents: [{ ...HALF_INTENT, status: "publishing" }] });
	const blocked = assertNoOpenReleaseIntents(publishingPolicy, { tag: HALF_TAG });
	assert.equal(blocked.ok, false);
	assert.ok(blocked.reasons.some((item) => item.code === "release-intent-publishing"));
	assert.equal(assertNoOpenReleaseIntents(publishingPolicy, { tag: HALF_TAG, resumeUnknown: true }).ok, true);
});

test("publish attempt phases: publishing requires carrier/plugin phase; carrier visibility cannot erase plugin uncertainty", () => {
	const submittedPolicy = policyWith({ intents: [{ ...HALF_INTENT, status: "submitted" }] });
	// 缺阶段必须 fail-closed，避免产生无法区分产物的 publishing。
	const noPhase = markReleaseIntent(submittedPolicy, { tag: HALF_TAG, status: "publishing" });
	assert.equal(noPhase.ok, false);
	assert.ok(noPhase.reasons.some((item) => item.code === "release-intent-publish-phase-required"));

	const carrierAttempt = markReleaseIntent(submittedPolicy, { tag: HALF_TAG, status: "publishing", publishPhase: "carrier" });
	assert.equal(carrierAttempt.ok, true, JSON.stringify(carrierAttempt.reasons));
	assert.equal(carrierAttempt.policy.intents.at(-1).publishPhase, "carrier");
	assert.match(carrierAttempt.policy.intents.at(-1).publishRequestedAt, /^\d{4}-\d{2}-\d{2}T/);
	// carrier 可见 → carrier-published（阶段=carrier，插件请求确定未发出）。
	const half = markReleaseIntent(carrierAttempt.policy, { tag: HALF_TAG, status: "carrier-published" });
	assert.equal(half.ok, true);
	// 插件 publish attempt 记录 plugin 阶段。
	const pluginAttempt = markReleaseIntent(half.policy, { tag: HALF_TAG, status: "publishing", publishPhase: "plugin" });
	assert.equal(pluginAttempt.ok, true);
	assert.equal(pluginAttempt.policy.intents.at(-1).publishPhase, "plugin");
	// 插件 attempt 未确认时，不得凭 carrier 可见降级为 carrier-published（由 workflow/gating 保证）。
	assert.equal(assertNoOpenReleaseIntents(pluginAttempt.policy, { tag: HALF_TAG }).ok, false);
	assert.equal(assertNoOpenReleaseIntents(pluginAttempt.policy, { tag: HALF_TAG, resumeUnknown: true }).ok, true);
});

test("global open-intent block: recovery writes must not bypass other tags' unresolved intents", () => {
	const policy = policyWith({
		intents: [
			{ ...HALF_INTENT, status: "carrier-published" },
			{ ...HALF_INTENT, tag: "v3.2.4-alpha.3", pluginVersion: "3.2.4-alpha.3", carrierVersion: "3.2.4-alpha.3-app", status: "unknown" },
		],
	});
	// 恢复自身 tag：排除自身后，其它 tag 的 unknown 仍阻断。
	const others = assertNoOpenReleaseIntents(policy, { excludeTag: HALF_TAG });
	assert.equal(others.ok, false);
	assert.ok(others.reasons.some((item) => item.code === "release-intent-unknown"));
	// 只读历史 tag（无未闭合 intent）不调用该检查；直接检查全局也能看出阻断。
	assert.equal(assertNoOpenReleaseIntents(policy).ok, false);
});

// ── registry 可见性三态与迟到复核（issue #219 P0-1/P2-2）────────────────────────────

test("registry visibility classification distinguishes never-accepted / accepted-not-visible / staged", () => {
	assert.equal(classifyRegistryVisibility({ visible: true }), VISIBILITY_STATES.VISIBLE);
	assert.equal(
		classifyRegistryVisibility({ visible: false, versionTime: "2026-12-10T15:12:00.000Z" }),
		VISIBILITY_STATES.ACCEPTED_NOT_VISIBLE,
		"time 已有版本条目但版本不可见 → 继续等待，不是从未接受",
	);
	assert.equal(
		classifyRegistryVisibility({ visible: false, versionTime: null, packageTimeAvailable: true }),
		VISIBILITY_STATES.NOT_ACCEPTED,
	);
	assert.equal(
		classifyRegistryVisibility({ visible: false, versionTime: null, stagedHint: true }),
		VISIBILITY_STATES.STAGED,
	);
	assert.equal(
		classifyRegistryVisibility({ visible: false, versionTime: null, packageTimeAvailable: false }),
		VISIBILITY_STATES.UNKNOWN,
	);
});

test("late recheck: unknown converges to published/carrier-published/failed with registry evidence", () => {
	const carrierIntegrity = integrity("registrycarrier");
	const intent = {
		...HALF_INTENT,
		status: "unknown",
		integrity: carrierIntegrity,
	};
	const times = {
		[HALF_INTENT.pluginVersion]: "2026-12-10T15:12:00.000Z",
		[HALF_INTENT.carrierVersion]: "2026-12-10T15:12:00.000Z",
	};

	const both = reconcileUnknownReleaseIntent({
		intent,
		visibleVersions: [HALF_INTENT.pluginVersion, HALF_INTENT.carrierVersion],
		carrierIntegrity,
		versionTimes: times,
	});
	assert.equal(both.ok, true, JSON.stringify(both.reasons));
	assert.equal(both.conclusion, "published");
	assert.equal(both.markStatus, "published");
	assert.equal(both.integrity, carrierIntegrity);

	// R3：旧 intent 没有 expected integrity 时不能仅凭「两版本可见」自动 published。
	const legacyIntent = { ...intent };
	delete legacyIntent.integrity;
	const legacy = reconcileUnknownReleaseIntent({
		intent: legacyIntent,
		visibleVersions: [HALF_INTENT.pluginVersion, HALF_INTENT.carrierVersion],
		carrierIntegrity,
		versionTimes: times,
	});
	assert.equal(legacy.ok, false);
	assert.equal(legacy.conclusion, "manual", "无期望 integrity → manual，不写 published");
	assert.ok(legacy.reasons.some((item) => item.code === "release-intent-integrity-missing"));
	const legacyNoObserved = reconcileUnknownReleaseIntent({
		intent: legacyIntent,
		visibleVersions: [HALF_INTENT.pluginVersion, HALF_INTENT.carrierVersion],
		carrierIntegrity: null,
		versionTimes: times,
	});
	assert.equal(legacyNoObserved.conclusion, "manual");

	const mismatch = reconcileUnknownReleaseIntent({
		intent,
		visibleVersions: [HALF_INTENT.pluginVersion, HALF_INTENT.carrierVersion],
		carrierIntegrity: integrity("othercarrier"),
		versionTimes: times,
	});
	assert.equal(mismatch.ok, false);
	assert.equal(mismatch.conclusion, "manual", "integrity 不符不得自动写 failed（failed 可复用 tag、会解除全局阻断）");
	assert.equal(mismatch.markStatus, null);
	assert.ok(mismatch.reasons.some((item) => item.code === "carrier-integrity-mismatch"));

	const carrierOnly = reconcileUnknownReleaseIntent({
		intent: { ...intent, publishPhase: "carrier" },
		visibleVersions: [HALF_INTENT.carrierVersion],
		carrierIntegrity,
		versionTimes: times,
	});
	assert.equal(carrierOnly.ok, true);
	assert.equal(carrierOnly.conclusion, "carrier-published", "attempt=carrier 时 carrier 可见可收敛半发布");

	// attempt 阶段不是 carrier（plugin/未记录）：carrier 可见不能证明插件请求未发出。
	for (const publishPhase of ["plugin", undefined]) {
		const unsafe = reconcileUnknownReleaseIntent({
			intent: { ...intent, publishPhase },
			visibleVersions: [HALF_INTENT.carrierVersion],
			carrierIntegrity,
			versionTimes: times,
		});
		assert.equal(unsafe.ok, false, `phase=${publishPhase ?? "none"} 不得降级`);
		assert.equal(unsafe.conclusion, "inconclusive");
		assert.ok(unsafe.reasons.some((item) => item.code === "release-attempt-phase-unresolved"));
	}

	const pluginOnly = reconcileUnknownReleaseIntent({
		intent,
		visibleVersions: [HALF_INTENT.pluginVersion],
		versionTimes: times,
	});
	assert.equal(pluginOnly.ok, false);
	assert.equal(pluginOnly.conclusion, "manual", "插件先于载体可见不得自动收敛");

	const acceptedPending = reconcileUnknownReleaseIntent({
		intent,
		visibleVersions: [],
		carrierIntegrity: null,
		versionTimes: { [HALF_INTENT.carrierVersion]: "2026-12-10T15:12:00.000Z" },
	});
	assert.equal(acceptedPending.ok, false);
	assert.equal(acceptedPending.conclusion, "inconclusive", "已接受未可见：继续等，不得判未发布");
	assert.equal(acceptedPending.visibility.carrier, VISIBILITY_STATES.ACCEPTED_NOT_VISIBLE);

	// 缺席只是负面快照：versions 与 time 都无条目时绝不判 failed（终态会解除全局阻断）。
	const absent = reconcileUnknownReleaseIntent({
		intent,
		visibleVersions: [],
		versionTimes: { created: "2026-01-01T00:00:00.000Z" },
	});
	assert.equal(absent.ok, false);
	assert.equal(absent.conclusion, "inconclusive", "versions/time 均缺 → inconclusive，不写终态");
	assert.ok(absent.reasons.some((item) => item.code === "release-visibility-absence-inconclusive"));

	// 明确的 npm 拒绝码（请求到达 registry 被拒绝）才可作为 failed。
	const rejected = reconcileUnknownReleaseIntent({
		intent,
		visibleVersions: [],
		versionTimes: { created: "2026-01-01T00:00:00.000Z" },
		rejectionCode: "E403",
		rejectionEvidence: "log:/tmp/npm.log:sha256:abc123",
	});
	assert.equal(rejected.ok, true);
	assert.equal(rejected.conclusion, "failed", "拒绝码 + 可核验证据 → failed");
	assert.ok(rejected.reasons.some((item) => item.code === "release-visibility-authoritatively-rejected"));

	// R4：拒绝码不能只凭人工字符串；缺证据 → manual，不写 failed。
	const rejectionNoEvidence = reconcileUnknownReleaseIntent({
		intent,
		visibleVersions: [],
		versionTimes: { created: "2026-01-01T00:00:00.000Z" },
		rejectionCode: "E403",
	});
	assert.equal(rejectionNoEvidence.ok, false);
	assert.equal(rejectionNoEvidence.conclusion, "manual");
	assert.ok(rejectionNoEvidence.reasons.some((item) => item.code === "release-rejection-evidence-missing"));
	// time 不可读时，即使有拒绝码/证据也不得判 failed。
	const rejectionNoTime = reconcileUnknownReleaseIntent({
		intent,
		visibleVersions: [],
		versionTimes: null,
		rejectionCode: "E403",
		rejectionEvidence: "log:/tmp/npm.log:sha256:abc123",
	});
	assert.equal(rejectionNoTime.ok, false);
	assert.equal(rejectionNoTime.conclusion, "inconclusive");

	// 中断残留的 publishing 与 unknown 同一复核语义。
	const publishing = reconcileUnknownReleaseIntent({
		intent: { ...intent, status: "publishing" },
		visibleVersions: [HALF_INTENT.pluginVersion, HALF_INTENT.carrierVersion],
		carrierIntegrity,
		versionTimes: times,
	});
	assert.equal(publishing.ok, true);
	assert.equal(publishing.conclusion, "published", "publishing + fully visible + integrity 一致 → published");

	const noEvidence = reconcileUnknownReleaseIntent({ intent, visibleVersions: [], versionTimes: null });
	assert.equal(noEvidence.ok, false);
	assert.equal(noEvidence.conclusion, "inconclusive", "time 不可读时不得当作未发布");

	const notUnknown = reconcileUnknownReleaseIntent({ intent: { ...intent, status: "published" }, visibleVersions: [] });
	assert.equal(notUnknown.ok, false);
	assert.equal(notUnknown.conclusion, "not-unknown");
	assert.ok(notUnknown.reasons.some((item) => item.code === "release-intent-not-unknown"));
});
