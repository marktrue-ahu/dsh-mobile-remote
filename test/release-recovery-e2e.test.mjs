// #220 S2-lite：端到端恢复演练（以 arm 账本为准，不依赖 GitHub UI 元数据）。
//
// 重放 v3.4.1 事故序列：
//   submitted → record-arm(carrier) → 发布 carrier（写入 arm 之后）→ 进程被杀（无 verified）
//   → carrier 迟到可见 → 插件 arm 不存在 → record-verified(carrier) → --resume
//   → record-arm(plugin) → 校验原封存字节（verify-artifact）→ 只发插件一次
//   → record-verified(plugin) → 标签收敛 → published。
//
// 断言核心：carrier 发送 1 次、插件 1 次；arm 之前一律不发布；标签只在最终收敛时移动；
// 无 revert、无假 failed；同一制品只允许一次发布许可（第二个 arm 被拒）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAdapters } from "./helpers/fake-release-adapters.mjs";
import { buildPolicySeed, writeFakeState } from "./helpers/release-fixtures.mjs";
import { fileIntegrity } from "../tools/release/lib/release-adapters.mjs";
import { buildRecoveryEvidence } from "../tools/release/release-recovery-evidence.mjs";

const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(ROOT_DIR, "tools", "release", "release-gate.mjs");
const FAKE_ADAPTERS = path.join(ROOT_DIR, "test", "helpers", "fake-release-adapters.mjs");
const RELEASE_CHECKS = path.join(ROOT_DIR, "dsh-mobile-app", "tools", "lib", "release-checks.mjs");

const PACKAGE_NAME = "@marktrue/dsh-mobile-remote";
const TAG = "v3.2.4-alpha.2";
const PLUGIN_VERSION = "3.2.4-alpha.2";
const CARRIER_VERSION = "3.2.4-alpha.2-app";
const BUILD = 33;
const PLUGIN_CONTENT_SHA = "c".repeat(64);

function makeIncidentFixture(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-recovery-arm-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const root = path.join(dir, "repo");
	fs.mkdirSync(path.join(root, "dsh-mobile-app", "tools", "lib"), { recursive: true });
	fs.mkdirSync(path.join(root, "dsh-mobile-app", "dist"), { recursive: true });
	fs.copyFileSync(RELEASE_CHECKS, path.join(root, "dsh-mobile-app", "tools", "lib", "release-checks.mjs"));
	fs.writeFileSync(path.join(root, "package.json"), `${JSON.stringify({
		name: PACKAGE_NAME,
		version: PLUGIN_VERSION,
		optionalDependencies: { [`${PACKAGE_NAME}-app`]: `npm:${PACKAGE_NAME}@${CARRIER_VERSION}` },
	}, null, 2)}\n`);
	fs.writeFileSync(path.join(root, "dsh-mobile-app", "pubspec.yaml"), `name: dsh_mobile_app\nversion: 3.2.4+${BUILD}\n`);
	fs.writeFileSync(path.join(root, "dsh-mobile-app", "dist", "manifest.json"), `${JSON.stringify({
		schema: 1,
		app: { version: `3.2.4+${BUILD}`, file: "DSH-Remote-v3.2.4.apk" },
		plugin: { version: PLUGIN_VERSION, contentSha256: PLUGIN_CONTENT_SHA },
	}, null, 2)}\n`);
	const carrierFile = path.join(root, "dsh-mobile-app", "dist", "app-carrier.tgz");
	const pluginFile = path.join(root, "dsh-mobile-app", "dist", "dsh-mobile-remote.tgz");
	fs.writeFileSync(carrierFile, Buffer.from("carrier tgz bytes (sealed before publish)"));
	fs.writeFileSync(pluginFile, Buffer.from("plugin tgz bytes (must be reused on recovery)"));
	const policyFile = path.join(dir, "build-policy.json");
	fs.writeFileSync(policyFile, `${JSON.stringify(buildPolicySeed({ intents: [] }), null, 2)}\n`);
	const historical = buildPolicySeed().legacyCarriers;
	const versions = historical.map((entry) => entry.version);
	const metadata = {};
	for (const entry of historical) metadata[entry.version] = { version: entry.version, dist: { integrity: entry.integrity } };
	// #221 R04：恢复证据要求 tag→commit 绑定（fake git 的 remoteTags）。
	const tagOid = "a".repeat(40);
	const stateFile = writeFakeState(dir, {
		releaseMeta: null,
		tags: [],
		tagFiles: {},
		remoteTags: { origin: [{ name: TAG, sha: tagOid }] },
		npm: {
			versions,
			metadata,
			distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.1", app: "3.2.4-alpha.1-app" },
			tarballs: {},
			times: { k: "valid", value: {} },
		},
	});
	const callsFile = path.join(dir, "fake-calls.jsonl");
	const evidenceFile = path.join(dir, "recovery-evidence.json");
	const collectedAt = new Date().toISOString();
	fs.writeFileSync(evidenceFile, `${JSON.stringify(buildRecoveryEvidence({
		repo: "marktrue-ahu/dsh-mobile-remote",
		tag: TAG,
		tagOid,
		run: { id: 48563212819, run_attempt: 1, status: "completed", conclusion: "failure", head_sha: tagOid, event: "push", created_at: collectedAt, updated_at: collectedAt },
		attempts: [{ run_attempt: 1, status: "completed", conclusion: "failure", created_at: collectedAt, updated_at: collectedAt }],
		runsForTag: [{ id: 48563212819, run_attempt: 1, status: "completed", conclusion: "failure", head_sha: tagOid, created_at: collectedAt, updated_at: collectedAt }],
		artifacts: [{ id: 1, name: "release-artifacts-" + TAG + "-48563212819", size_in_bytes: 1024, expired: false, created_at: collectedAt, expires_at: collectedAt }],
		toolsCommit: "d".repeat(40),
		collectedAt,
		ghBin: "gh",
		command: "fixture",
	}), null, 2)}\n`);
	return { dir, root, policyFile, stateFile, callsFile, carrierFile, pluginFile, evidenceFile, tagOid };
}

function envOf(fixture) {
	return { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile, DSH_RELEASE_FAKE_CALLS: fixture.callsFile };
}

function run(fixture, args) {
	return spawnSync(process.execPath, [CLI, ...args, "--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json"], {
		encoding: "utf8",
		env: envOf(fixture),
	});
}

function readState(fixture) {
	return JSON.parse(fs.readFileSync(fixture.stateFile, "utf8"));
}
function writeState(fixture, state) {
	fs.writeFileSync(fixture.stateFile, `${JSON.stringify(state, null, 2)}\n`);
}
function readPolicy(fixture) {
	return JSON.parse(fs.readFileSync(fixture.policyFile, "utf8"));
}
function calls(fixture) {
	if (!fs.existsSync(fixture.callsFile)) return [];
	return fs.readFileSync(fixture.callsFile, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

/** 模拟 workflow 的 npm publish（经假适配器记录），并更新 registry 视图。 */
function publishArtifact(fixture, { version, appVersion = null, integrity, pluginContentSha256 = null }) {
	const state = readState(fixture);
	if (state.npm.versions.includes(version)) return false;
	state.allowWrites = true;
	writeState(fixture, state);
	const adapters = createAdapters({ env: envOf(fixture), packageName: PACKAGE_NAME });
	adapters.npm.publish(version);
	state.npm.versions.push(version);
	state.npm.metadata[version] = {
		version,
		...(appVersion === null ? {} : { appVersion }),
		dist: { integrity },
		...(pluginContentSha256 === null ? {} : { pluginContentSha256 }),
	};
	writeState(fixture, state);
	return true;
}

function moveDistTag(fixture, tag, version) {
	const state = readState(fixture);
	state.allowWrites = true;
	writeState(fixture, state);
	const adapters = createAdapters({ env: envOf(fixture), packageName: PACKAGE_NAME });
	adapters.npm.distTagAdd(tag, version);
	state.npm.distTags[tag] = version;
	writeState(fixture, state);
}

function addTime(fixture, version) {
	const state = readState(fixture);
	state.npm.times = { k: "valid", value: { ...(state.npm.times?.value ?? {}), [version]: "2026-12-11T14:20:00.000Z" } };
	writeState(fixture, state);
}

const BASE_ARGS = (fixture) => [
	"record-intent", "--policy", fixture.policyFile, "--tag", TAG, "--build", String(BUILD),
	"--carrier-file", fixture.carrierFile,
	"--plugin-file", fixture.pluginFile,
	"--manifest", path.join(fixture.root, "dsh-mobile-app", "dist", "manifest.json"),
	"--run-id", "48563212819", "--run-attempt", "1",
];

test("#220 S2-lite 端到端：arm-before-publish 的事故重放（carrier 1 次 / 插件 1 次 / 标签最后动）", (t) => {
	const fixture = makeIncidentFixture(t);
	const carrierSri = fileIntegrity(fixture.carrierFile);
	const pluginSri = fileIntegrity(fixture.pluginFile);

	// 1) 发布前写意图（期望 integrity 由产物字节推导）。
	const recorded = run(fixture, BASE_ARGS(fixture));
	assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
	assert.equal(readPolicy(fixture).intents[0].status, "submitted");

	// 2) 先 prepare（arm 之前的状态判定），再写 arm；arm 写不进就不发布。
	const prepared = run(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", TAG]);
	assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
	assert.equal(JSON.parse(prepared.stdout).state, "fresh");
	const armCarrier = run(fixture, [
		"record-arm", "--policy", fixture.policyFile, "--tag", TAG, "--kind", "carrier",
		"--carrier-file", fixture.carrierFile, "--run-id", "48563212819", "--run-attempt", "1",
		"--tools-commit", "d".repeat(40),
	]);
	assert.equal(armCarrier.status, 0, armCarrier.stdout + armCarrier.stderr);
	const armedPolicy = readPolicy(fixture);
	assert.equal(armedPolicy.intents[0].arms.length, 1);
	assert.equal(armedPolicy.intents[0].arms[0].sri, carrierSri);
	assert.equal(armedPolicy.intents[0].arms[0].kind, "carrier");

	// 3) arm 之后才发布 carrier（唯一一次）。
	assert.equal(publishArtifact(fixture, {
		version: CARRIER_VERSION,
		appVersion: `3.2.4+${BUILD}`,
		integrity: carrierSri,
		pluginContentSha256: PLUGIN_CONTENT_SHA,
	}), true);
	addTime(fixture, CARRIER_VERSION);

	// 4) 进程在写 verified 之前被杀（这里不调用 record-verified）。迟到可见：把 carrier 从
	//    versions 移除再放回，模拟「已接受但尚未可见 → 40 分钟后可见」。
	let state = readState(fixture);
	state.npm.versions = state.npm.versions.filter((version) => version !== CARRIER_VERSION);
	writeState(fixture, state);
	// 未核销 arm → 普通重跑必须阻断（不得再发 carrier）。
	const blocked = run(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", TAG]);
	assert.equal(blocked.status, 1);
	assert.ok(JSON.parse(blocked.stdout).reasons.some((entry) => entry.code === "arm-unsettled"));
	// 插件 arm 不存在，但 carrier 未核销 → resume 也必须拒绝。
	const premature = run(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", TAG, "--resume", "--operator", "ops",
	]);
	assert.equal(premature.status, 1);
	assert.ok(JSON.parse(premature.stdout).reasons.some((entry) => entry.code === "carrier-not-verified"));
	// 40 分钟后 carrier 可见。
	state = readState(fixture);
	state.npm.versions.push(CARRIER_VERSION);
	writeState(fixture, state);

	// 5) 核销 carrier（registry 实测 == arm.sri），再走 --resume。
	const verifiedCarrier = run(fixture, [
		"record-verified", "--policy", fixture.policyFile, "--tag", TAG, "--kind", "carrier",
		"--run-id", "48563212819",
	]);
	assert.equal(verifiedCarrier.status, 0, verifiedCarrier.stdout + verifiedCarrier.stderr);
	assert.equal(readPolicy(fixture).intents[0].verified.at(-1).sri, carrierSri);

	const resumed = run(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", TAG, "--resume", "--operator", "release-operator",
		"--reason", "carrier visible, plugin never dispatched after the run was killed",
		"--confirm-no-manual-publish", "维护者确认：该 tag 没有额外人工 npm publish",
		"--evidence", fixture.evidenceFile, "--tools-ref", "d".repeat(40),
	]);
	assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
	assert.equal(JSON.parse(resumed.stdout).resumed, true);
	let policy = readPolicy(fixture);
	assert.equal(policy.intents[0].status, "submitted");
	assert.equal(policy.intents[0].recovery.history.length, 1);
	// #221 R04：permit 由 tag+run+tagOid 确定（一次性），证据 digest 单独留痕。
	assert.match(policy.intents[0].recovery.history[0].permit, /^resume:v3\.2\.4-alpha\.2:48563212819:/);
	assert.match(policy.intents[0].recovery.history[0].bundleDigest, /^sha256:[0-9a-f]{64}$/);

	// 6) 恢复只发插件：**先**对照首次发布封存的期望校验原字节，**再** arm，然后才发布。
	//    （修复前 verify-artifact 只认已存在的 arm，而 resume 要求插件 arm 不存在 → 必停 arm-missing。）
	const artifactOk = run(fixture, [
		"verify-artifact", "--policy", fixture.policyFile, "--tag", TAG,
		"--kind", "plugin", "--plugin-file", fixture.pluginFile,
	]);
	assert.equal(artifactOk.status, 0, artifactOk.stdout + artifactOk.stderr);
	assert.equal(JSON.parse(artifactOk.stdout).verdict, "matches-sealed-expectation");
	const rebuiltFile = path.join(fixture.dir, "plugin-rebuilt.tgz");
	fs.writeFileSync(rebuiltFile, Buffer.from("rebuilt plugin bytes (non-deterministic build)"));
	const artifactBad = run(fixture, [
		"verify-artifact", "--policy", fixture.policyFile, "--tag", TAG,
		"--kind", "plugin", "--plugin-file", rebuiltFile,
	]);
	assert.equal(artifactBad.status, 1);
	assert.ok(JSON.parse(artifactBad.stdout).reasons.some((entry) => entry.code === "artifact-sri-mismatch"));
	// 重建字节也不得被 arm（arm 必须与封存期望一致）。
	const rebuiltArm = run(fixture, [
		"record-arm", "--policy", fixture.policyFile, "--tag", TAG, "--kind", "plugin",
		"--plugin-file", rebuiltFile, "--run-id", "48563212820", "--run-attempt", "1",
	]);
	assert.equal(rebuiltArm.status, 1);
	assert.ok(JSON.parse(rebuiltArm.stdout).reasons.some((entry) => entry.code === "arm-sri-mismatch"));

	const armPlugin = run(fixture, [
		"record-arm", "--policy", fixture.policyFile, "--tag", TAG, "--kind", "plugin",
		"--plugin-file", fixture.pluginFile, "--run-id", "48563212820", "--run-attempt", "1",
	]);
	assert.equal(armPlugin.status, 0, armPlugin.stdout + armPlugin.stderr);
	assert.equal(readPolicy(fixture).intents[0].arms.at(-1).sri, pluginSri);

	// 第二个插件 arm（不同 attempt）必须被拒：同一制品只允许一次发布许可。
	const secondArm = run(fixture, [
		"record-arm", "--policy", fixture.policyFile, "--tag", TAG, "--kind", "plugin",
		"--plugin-file", fixture.pluginFile, "--run-id", "48563212820", "--run-attempt", "2",
	]);
	assert.equal(secondArm.status, 1);
	assert.ok(JSON.parse(secondArm.stdout).reasons.some((entry) => entry.code === "arm-already-open"));

	// 7) 只发插件一次（原始字节），carrier 不再发送。
	assert.equal(publishArtifact(fixture, { version: PLUGIN_VERSION, integrity: pluginSri }), true);
	addTime(fixture, PLUGIN_VERSION);
	assert.equal(publishArtifact(fixture, { version: CARRIER_VERSION, appVersion: `3.2.4+${BUILD}`, integrity: carrierSri }), false, "carrier 不得重发");
	const verifiedPlugin = run(fixture, [
		"record-verified", "--policy", fixture.policyFile, "--tag", TAG, "--kind", "plugin",
		"--run-id", "48563212820",
	]);
	assert.equal(verifiedPlugin.status, 0, verifiedPlugin.stdout + verifiedPlugin.stderr);

	// 8) 通道收敛后才 published（双端 verified + registry 实测）。
	moveDistTag(fixture, "alpha", PLUGIN_VERSION);
	moveDistTag(fixture, "app", CARRIER_VERSION);
	const published = run(fixture, [
		"mark-intent", "--policy", fixture.policyFile, "--tag", TAG, "--status", "published",
	]);
	assert.equal(published.status, 0, published.stdout + published.stderr);
	policy = readPolicy(fixture);
	assert.equal(policy.intents[0].status, "published");

	// 9) 发送次数 / 顺序 / 指针单调 / 无假 failed。
	const writeCalls = calls(fixture).filter((entry) => entry.kind.startsWith("npm."));
	const publishes = writeCalls.filter((entry) => entry.kind === "npm.publish").map((entry) => entry.args[0]);
	assert.deepEqual(publishes, [CARRIER_VERSION, PLUGIN_VERSION], "carrier 恰好 1 次、插件恰好 1 次");
	const tagAdds = writeCalls.filter((entry) => entry.kind === "npm.distTagAdd");
	assert.deepEqual(tagAdds.map((entry) => entry.args.slice(0, 2)), [["alpha", PLUGIN_VERSION], ["app", CARRIER_VERSION]]);
	assert.ok(writeCalls.findIndex((entry) => entry.kind === "npm.distTagAdd") > writeCalls.map((entry) => entry.kind).lastIndexOf("npm.publish"), "标签只在最终收敛时移动");
	assert.equal(writeCalls.filter((entry) => entry.kind === "npm.distTagRemove").length, 0, "不得移除/回退 dist-tag");
	assert.equal(policy.intents.filter((intent) => intent.status === "failed").length, 0, "不得写假 failed");

	// 10) 只读复核仍给出历史结论。
	const readonly = run(fixture, ["verify-readonly", "--policy", fixture.policyFile, "--tag", TAG]);
	assert.equal(readonly.status, 0, readonly.stdout + readonly.stderr);
	assert.equal(JSON.parse(readonly.stdout).verdict, "historical-readonly");
});

test("#220 S2-lite 端到端反例：arm 写失败时绝不发布（写次数为 0）", (t) => {
	const fixture = makeIncidentFixture(t);
	assert.equal(run(fixture, BASE_ARGS(fixture)).status, 0);
	// 插件 arm 不存在却先写 verified → 拒绝；模拟 workflow 的「arm 步骤失败即退出」。
	const before = calls(fixture).filter((entry) => entry.kind === "npm.publish").length;
	const badVerified = run(fixture, [
		"record-verified", "--policy", fixture.policyFile, "--tag", TAG, "--kind", "carrier",
	]);
	assert.equal(badVerified.status, 1);
	assert.ok(JSON.parse(badVerified.stdout).reasons.some((entry) => entry.code === "arm-missing"));
	// arm 坐标不符（错误 build）→ 拒绝。
	const wrongBuild = run(fixture, [
		"record-arm", "--policy", fixture.policyFile, "--tag", TAG, "--kind", "carrier",
		"--carrier-file", fixture.carrierFile, "--build", "34", "--run-id", "1",
	]);
	assert.equal(wrongBuild.status, 1);
	// 上述失败之后仍然没有任何发布（workflow 的前置失败分支）。
	assert.equal(calls(fixture).filter((entry) => entry.kind === "npm.publish").length, before);
});
