// #220 S1.5：端到端恢复演练（本切片的验收核心）。
//
// 完整重放 v3.4.1 事故序列：
//   submitted → 轮询超时 unknown → carrier 迟到可见、插件无 → run 证据判 plugin-not-dispatched
//   → 授权 --resume → 只发插件一次 → 双包身份核验 → 通道收敛 → published。
//
// 断言重点（审查会盯的几条）：
//   - carrier 发送次数恒为 1、插件发送次数为 1；
//   - 无 revert（dist-tag 只前进，且只在两包都落地后才移动）；
//   - 无假性 failed（恢复过程不得用 failed 解阻断）；
//   - 插件请求未发之前，任何恢复出口在 maybe-dispatched 证据下都拒绝且写次数为 0。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAdapters } from "./helpers/fake-release-adapters.mjs";
import { buildPolicySeed, writeFakeState } from "./helpers/release-fixtures.mjs";
import { fileIntegrity } from "../tools/lib/release-adapters.mjs";
import { createWriteSink } from "./helpers/release-write-sink.mjs";
import { buildEvidenceFromFixture } from "../tools/release-run-evidence.mjs";

const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(ROOT_DIR, "tools", "release-gate.mjs");
const FAKE_ADAPTERS = path.join(ROOT_DIR, "test", "helpers", "fake-release-adapters.mjs");
const RELEASE_CHECKS = path.join(ROOT_DIR, "dsh-mobile-app", "tools", "lib", "release-checks.mjs");

const PACKAGE_NAME = "@marktrue/dsh-mobile-remote";
const TAG = "v3.2.4-alpha.2";
const PLUGIN_VERSION = "3.2.4-alpha.2";
const CARRIER_VERSION = "3.2.4-alpha.2-app";
const BUILD = 33;
const PLUGIN_CONTENT_SHA = "c".repeat(64);
const TAG_COMMIT = "b".repeat(40);

function makeIncidentFixture(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-recovery-e2e-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const root = path.join(dir, "repo");
	fs.mkdirSync(path.join(root, "dsh-mobile-app", "tools", "lib"), { recursive: true });
	fs.mkdirSync(path.join(root, "dsh-mobile-app", "dist"), { recursive: true });
	fs.copyFileSync(RELEASE_CHECKS, path.join(root, "dsh-mobile-app", "tools", "lib", "release-checks.mjs"));
	const packageJson = {
		name: PACKAGE_NAME,
		version: PLUGIN_VERSION,
		optionalDependencies: { [`${PACKAGE_NAME}-app`]: `npm:${PACKAGE_NAME}@${CARRIER_VERSION}` },
	};
	fs.writeFileSync(path.join(root, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`);
	fs.writeFileSync(path.join(root, "dsh-mobile-app", "pubspec.yaml"), `name: dsh_mobile_app\nversion: 3.2.4+${BUILD}\n`);
	const manifest = {
		schema: 1,
		app: { version: `3.2.4+${BUILD}`, file: "DSH-Remote-v3.2.4.apk" },
		plugin: { version: PLUGIN_VERSION, contentSha256: PLUGIN_CONTENT_SHA },
	};
	fs.writeFileSync(path.join(root, "dsh-mobile-app", "dist", "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	const carrierFile = path.join(root, "dsh-mobile-app", "dist", "app-carrier-v3.2.4-alpha.2.tgz");
	const pluginFile = path.join(root, "dsh-mobile-app", "dist", "dsh-mobile-remote-v3.2.4-alpha.2.tgz");
	fs.writeFileSync(carrierFile, Buffer.from("carrier tgz bytes (sealed at intent time)"));
	fs.writeFileSync(pluginFile, Buffer.from("plugin tgz bytes"));
	const policy = buildPolicySeed({ intents: [] });
	const policyFile = path.join(dir, "build-policy.json");
	fs.writeFileSync(policyFile, `${JSON.stringify(policy, null, 2)}\n`);

	// 初始 registry：历史 carrier 已发布；app/alpha 指针都停在上一个版本。
	const historical = buildPolicySeed().legacyCarriers;
	const versions = historical.map((entry) => entry.version);
	const metadata = {};
	for (const entry of historical) {
		metadata[entry.version] = { version: entry.version, dist: { integrity: entry.integrity } };
	}
	const stateFile = writeFakeState(dir, {
		releaseMeta: null,
		tags: [],
		tagFiles: {},
		remoteTags: {},
		npm: {
			versions,
			metadata,
			distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.1", app: "3.2.4-alpha.1-app" },
			tarballs: {},
			times: { k: "valid", value: {} },
		},
	});
	const callsFile = path.join(dir, "fake-calls.jsonl");
	return { dir, root, policyFile, stateFile, callsFile, carrierFile, pluginFile, manifest };
}

function envOf(fixture) {
	return { ...process.env, DSH_RELEASE_FAKE_STATE: fixture.stateFile, DSH_RELEASE_FAKE_CALLS: fixture.callsFile };
}

function gate(args) {
	return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: envOf(args.fixture) });
}

function run(fixture, args) {
	return spawnSync(process.execPath, [
		CLI, ...args,
		"--root", fixture.root, "--adapters", FAKE_ADAPTERS, "--json",
	], { encoding: "utf8", env: envOf(fixture) });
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

/** 模拟 workflow 的 `npm publish <file> --tag ...`：经假适配器记录写次数，再更新 registry 视图。 */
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

/** 模拟 workflow 的 `npm dist-tag add`。 */
function moveDistTag(fixture, tag, version) {
	const state = readState(fixture);
	state.allowWrites = true;
	writeState(fixture, state);
	const adapters = createAdapters({ env: envOf(fixture), packageName: PACKAGE_NAME });
	adapters.npm.distTagAdd(tag, version);
	state.npm.distTags[tag] = version;
	writeState(fixture, state);
}

/** 给严格 time 视图加一条版本时间戳（模拟 registry 侧「已接受」信号）。 */
function addTime(fixture, version) {
	const state = readState(fixture);
	state.npm.times = { k: "valid", value: { ...(state.npm.times?.value ?? {}), [version]: "2026-12-11T14:20:00.000Z" } };
	writeState(fixture, state);
}

/** 生成 run 证据（默认：carrier 步骤跑完、插件步骤从未开始）。 */
function writeEvidence(fixture, { pluginStarted = false, label = "base" } = {}) {
	const runFixture = {
		repo: "201222-L/dsh-mobile-remote",
		runId: 48336014969,
		tag: TAG,
		tagObjectOid: "a".repeat(40),
		tagCommitOid: TAG_COMMIT,
		run: {
			id: 48336014969,
			run_attempt: 1,
			head_sha: TAG_COMMIT,
			head_branch: TAG,
			path: ".github/workflows/publish-npm.yml",
			event: "push",
			conclusion: "failure",
		},
		jobs: { jobs: [{ name: "publish", steps: [
			{ name: "Publish carrier", started_at: "2026-12-11T14:18:42Z", completed_at: "2026-12-11T14:32:42Z", conclusion: "success" },
			pluginStarted
				? { name: "Publish plugin", started_at: "2026-12-11T14:33:00Z", completed_at: "2026-12-11T14:33:05Z", conclusion: "failure" }
				: { name: "Publish plugin", started_at: null, completed_at: null, conclusion: "skipped" },
		] }] },
		expected: { pluginVersion: PLUGIN_VERSION, carrierVersion: CARRIER_VERSION, build: BUILD },
		collectedAt: "2026-12-11T15:30:00.000Z",
	};
	const bundle = buildEvidenceFromFixture(runFixture);
	const file = path.join(fixture.dir, `run-evidence-${label}.json`);
	fs.writeFileSync(file, `${JSON.stringify(bundle, null, 2)}\n`);
	return { file, bundle };
}

test("#220 S1.5 端到端：v3.4.1 事故重放（carrier 1 次 / 插件 1 次 / 无 revert / 无假 failed）", (t) => {
	const fixture = makeIncidentFixture(t);
	// 真实发布时 registry 的 dist.integrity 就是**产物字节**的 sha512；这里用同一文件实算，
	// 才能验证「恢复时核的字节 == 当初封存的期望」。
	const carrierIntegrity = fileIntegrity(fixture.carrierFile);
	const pluginIntegrity = fileIntegrity(fixture.pluginFile);

	// ── 1) 发布前：写意图（期望 integrity 由产物字节推导 + manifest 封存） ──
	const recorded = run(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", TAG, "--build", String(BUILD),
		"--carrier-file", fixture.carrierFile,
		"--manifest", path.join(fixture.root, "dsh-mobile-app", "dist", "manifest.json"),
		"--run-id", "48336014969", "--run-attempt", "1",
	]);
	assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
	let policy = readPolicy(fixture);
	assert.equal(policy.intents.length, 1);
	assert.equal(policy.intents[0].status, "submitted");
	assert.equal(policy.intents[0].pluginContentSha256, PLUGIN_CONTENT_SHA);
	assert.equal(policy.intents[0].runId, 48336014969);

	// ── 2) prepare：fresh 可发 ──
	const prepared = run(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", TAG]);
	assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
	assert.equal(JSON.parse(prepared.stdout).state, "fresh");

	// ── 3) 发布 carrier（唯一一次），随后可见性轮询超时 → unknown ──
	assert.equal(publishArtifact(fixture, { version: CARRIER_VERSION, appVersion: `3.2.4+${BUILD}`, integrity: carrierIntegrity, pluginContentSha256: PLUGIN_CONTENT_SHA }), true);
	addTime(fixture, CARRIER_VERSION);
	const unknown = run(fixture, ["mark-intent", "--policy", fixture.policyFile, "--tag", TAG, "--status", "unknown", "--note", "carrier visibility timeout"]);
	assert.equal(unknown.status, 0, unknown.stdout + unknown.stderr);
	assert.equal(readPolicy(fixture).intents[0].status, "unknown");

	// ── 4) 40 分钟后 carrier 迟到可见（versions 出现），插件仍无 ──
	// 先把 carrier 从 versions 里移除再重新加入，模拟「先不可见、后可见」。
	let state = readState(fixture);
	state.npm.versions = state.npm.versions.filter((version) => version !== CARRIER_VERSION);
	writeState(fixture, state);
	const stillInvisible = run(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", TAG]);
	assert.equal(stillInvisible.status, 1, "carrier 不可见 + 意图 unknown 时必须阻断");
	assert.ok(JSON.parse(stillInvisible.stdout).reasons.some((entry) => entry.code === "release-intent-unknown"));
	state = readState(fixture);
	state.npm.versions.push(CARRIER_VERSION);
	writeState(fixture, state);
	const blocked = run(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", TAG]);
	assert.equal(blocked.status, 1, "carrier 已可见但意图 unknown 时仍必须阻断（S1 的缺证阻断）");

	// ── 5) 反例：插件步骤已开始（maybe-dispatched）→ 两条出口都拒、写次数 0 ──
	const maybeEvidence = writeEvidence(fixture, { pluginStarted: true, label: "maybe" });
	for (const action of ["--resume", "--abandon"]) {
		const sink = createWriteSink({ policyFile: fixture.policyFile, callsFile: fixture.callsFile });
		const denied = run(fixture, [
			"record-intent", "--policy", fixture.policyFile, "--tag", TAG,
			action, "--evidence", maybeEvidence.file, "--operator", "ops", "--allow-fixture-evidence",
		]);
		assert.equal(denied.status, 1, `${action}: ${denied.stdout}${denied.stderr}`);
		assert.ok(JSON.parse(denied.stdout).reasons.some((entry) => entry.code === "evidence-verdict-not-not-dispatched"));
		assert.equal(sink.total(), 0, `${action} 在 maybe-dispatched 证据下写次数必须为 0`);
	}

	// ── 6) 权威 run 证据（插件步骤 skipped）→ --resume 一次性放行 ──
	const evidence = writeEvidence(fixture, { label: "not-dispatched" });
	const resumed = run(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", TAG,
		"--resume", "--evidence", evidence.file, "--operator", "release-operator", "--allow-fixture-evidence",
	]);
	assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
	const resumedReport = JSON.parse(resumed.stdout);
	assert.equal(resumedReport.resumed, true);
	policy = readPolicy(fixture);
	assert.equal(policy.intents[0].status, "submitted", "恢复后意图归位 submitted");
	assert.equal(policy.intents[0].recovery.history.length, 1);
	assert.equal(policy.intents[0].recovery.history[0].action, "resume");
	assert.equal(policy.intents[0].recovery.history[0].bundleDigest, evidence.bundle.digest);

	// ── 7) prepare：partial-carrier，插件可续发（先判插件已通过） ──
	const recovered = run(fixture, ["prepare", "--policy", fixture.policyFile, "--tag", TAG]);
	assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
	const recoveredReport = JSON.parse(recovered.stdout);
	assert.equal(recoveredReport.state, "partial-carrier");
	assert.equal(recoveredReport.pluginEvidence, "clear-to-resume-plugin");

	// ── 8) 只发插件一次（carrier 不重发） ──
	assert.equal(publishArtifact(fixture, { version: PLUGIN_VERSION, integrity: pluginIntegrity }), true);
	addTime(fixture, PLUGIN_VERSION);
	assert.equal(publishArtifact(fixture, { version: CARRIER_VERSION, appVersion: `3.2.4+${BUILD}`, integrity: carrierIntegrity }), false, "carrier 不得重发");

	// ── 9) 通道收敛：alpha/app 在双包落地后才移动 ──
	moveDistTag(fixture, "alpha", PLUGIN_VERSION);
	moveDistTag(fixture, "app", CARRIER_VERSION);

	// ── 10) published：双制品 registry integrity ──
	const published = run(fixture, [
		"mark-intent", "--policy", fixture.policyFile, "--tag", TAG, "--status", "published",
		"--integrity", carrierIntegrity, "--plugin-integrity", pluginIntegrity,
	]);
	assert.equal(published.status, 0, published.stdout + published.stderr);
	policy = readPolicy(fixture);
	assert.equal(policy.intents[0].status, "published");

	// ── 断言：发送次数、顺序、指针单调、无假 failed ──
	const writeCalls = calls(fixture).filter((entry) => entry.kind.startsWith("npm."));
	const publishes = writeCalls.filter((entry) => entry.kind === "npm.publish").map((entry) => entry.args[0]);
	assert.deepEqual(publishes, [CARRIER_VERSION, PLUGIN_VERSION], "carrier 恰好 1 次、插件恰好 1 次，顺序固定");
	const tagAdds = writeCalls.filter((entry) => entry.kind === "npm.distTagAdd");
	assert.deepEqual(tagAdds.map((entry) => entry.args.slice(0, 2)), [["alpha", PLUGIN_VERSION], ["app", CARRIER_VERSION]], "标签只移动 alpha/app，且都在两次发布之后");
	const firstTagIndex = writeCalls.findIndex((entry) => entry.kind === "npm.distTagAdd");
	const lastPublishIndex = writeCalls.map((entry) => entry.kind).lastIndexOf("npm.publish");
	assert.ok(firstTagIndex > lastPublishIndex, "标签只在最终收敛时才移动");
	assert.equal(writeCalls.filter((entry) => entry.kind === "npm.distTagRemove").length, 0, "恢复过程不得移除/回退任何 dist-tag");
	assert.equal(policy.intents.filter((intent) => intent.status === "failed").length, 0, "恢复过程不得写假性 failed");

	// ── 11) 只读复核：历史只读结论 + 通道已收敛 ──
	const readonly = run(fixture, ["verify-readonly", "--policy", fixture.policyFile, "--tag", TAG]);
	assert.equal(readonly.status, 0, readonly.stdout + readonly.stderr);
	assert.equal(JSON.parse(readonly.stdout).verdict, "historical-readonly");
});

test("#220 S1.5 端到端反例：插件步骤已开始 → resume/abandon 拒绝且不改任何状态", (t) => {
	const fixture = makeIncidentFixture(t);
	const recorded = run(fixture, [
		"record-intent", "--policy", fixture.policyFile, "--tag", TAG, "--build", String(BUILD),
		"--carrier-file", fixture.carrierFile,
		"--manifest", path.join(fixture.root, "dsh-mobile-app", "dist", "manifest.json"),
	]);
	assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
	const before = { policy: fs.readFileSync(fixture.policyFile, "utf8"), state: fs.readFileSync(fixture.stateFile, "utf8") };
	const maybeEvidence = writeEvidence(fixture, { pluginStarted: true, label: "maybe-only" });
	for (const action of ["--resume", "--abandon"]) {
		const denied = run(fixture, [
			"record-intent", "--policy", fixture.policyFile, "--tag", TAG,
			action, "--evidence", maybeEvidence.file, "--operator", "ops", "--allow-fixture-evidence",
		]);
		assert.equal(denied.status, 1);
		assert.ok(JSON.parse(denied.stdout).reasons.some((entry) => entry.code === "evidence-verdict-not-not-dispatched"));
	}
	assert.equal(fs.readFileSync(fixture.policyFile, "utf8"), before.policy, "策略文件不得被改写");
	assert.equal(fs.readFileSync(fixture.stateFile, "utf8"), before.state, "registry 视图不得被改写");
});
