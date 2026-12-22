// #221 隔离端到端演练：**真实临时 Git 账本** + 假 registry（脚本化可见性/写计数），
// 按 workflow 的真实命令顺序重放正常发布、carrier 迟到可见后的受权恢复、发布后不可见
// 的 unknown 冻结、双包已见的收敛、以及有证终止。
//
// 为什么不是 YAML 断言：这里的每一步都是公开 CLI 入口（release-gate / release-recovery-evidence）
// 的真实调用序列；账本是真正的 git 仓库（commit + push + 非快进 CAS），registry 是状态文件。
// workflow 里由 bash 做的动作（npm publish / dist-tag / gh run download）在这里用等价的最小
// 模拟：publish 经假适配器记录调用次数，download 用「已存在的原件目录」代替网络。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAdapters } from "./helpers/fake-release-adapters.mjs";
import { buildPolicySeed, fixtureIntegrity, writeFakeState } from "./helpers/release-fixtures.mjs";
import { createWriteSink } from "./helpers/release-write-sink.mjs";
import { fileIntegrity } from "../tools/release/lib/release-adapters.mjs";

const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const GATE = path.join(ROOT_DIR, "tools", "release", "release-gate.mjs");
const EVIDENCE_CLI = path.join(ROOT_DIR, "tools", "release", "release-recovery-evidence.mjs");
const FAKE_ADAPTERS = path.join(ROOT_DIR, "test", "helpers", "fake-release-adapters.mjs");
const RELEASE_CHECKS = path.join(ROOT_DIR, "dsh-mobile-app", "tools", "lib", "release-checks.mjs");

const PACKAGE_NAME = "@marktrue/dsh-mobile-remote";
const TAG = "v3.2.4-alpha.2";
const PLUGIN_VERSION = "3.2.4-alpha.2";
const CARRIER_VERSION = "3.2.4-alpha.2-app";
const BUILD = 33;
const TOOLS_REF = "d".repeat(40);
const RUN_ID = 48336014969;
const PLUGIN_CONTENT_SHA = "c".repeat(64);

function git(cwd, ...args) {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

/**
 * 演练现场：真实 git 账本（bare + worktree）+ 假 registry 状态 + 首次封存原件。
 */
function makeDrill(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-solo-recovery-drill-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const bare = path.join(dir, "ledger.git");
	const ledger = path.join(dir, "ledger-work");
	execFileSync("git", ["init", "--bare", "--quiet", bare]);
	execFileSync("git", ["init", "--quiet", ledger]);
	git(ledger, "config", "user.email", "bot@example.com");
	git(ledger, "config", "user.name", "drill-bot");
	// release-meta 的初始权威内容。
	fs.writeFileSync(path.join(ledger, "build-policy.json"), `${JSON.stringify(buildPolicySeed({ intents: [] }), null, 2)}\n`);
	git(ledger, "add", "build-policy.json");
	git(ledger, "commit", "--quiet", "-m", "release-meta seed");
	git(ledger, "branch", "-m", "release-meta");
	git(ledger, "remote", "add", "origin", bare);
	git(ledger, "push", "--quiet", "origin", "release-meta");

	// tag 对象（evidence 的 tag→commit 绑定走真实 ls-remote）。
	git(ledger, "tag", "-a", TAG, "-m", `release ${TAG}`);
	git(ledger, "push", "--quiet", "origin", `refs/tags/${TAG}`);
	const tagOid = git(ledger, "rev-parse", `${TAG}^{}`);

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
	fs.writeFileSync(carrierFile, Buffer.from("carrier tgz bytes sealed before first publish"));
	fs.writeFileSync(pluginFile, Buffer.from("plugin tgz bytes sealed before first publish"));

	const state = {
		releaseMeta: null,
		tags: [],
		tagFiles: { [TAG]: { "package.json": fs.readFileSync(path.join(root, "package.json"), "utf8"), "dsh-mobile-app/pubspec.yaml": fs.readFileSync(path.join(root, "dsh-mobile-app", "pubspec.yaml"), "utf8") } },
		remoteTags: { origin: [{ name: TAG, sha: tagOid }] },
		npm: {
			versions: buildPolicySeed().legacyCarriers.map((entry) => entry.version),
			metadata: Object.fromEntries(buildPolicySeed().legacyCarriers.map((entry) => [entry.version, { version: entry.version, dist: { integrity: entry.integrity } }])),
			distTags: { latest: "3.2.3-rc.1", alpha: "3.2.4-alpha.1", app: "3.2.4-alpha.1-app" },
			tarballs: {},
			times: { k: "valid", value: {} },
		},
	};
	const stateFile = writeFakeState(dir, state);
	const callsFile = path.join(dir, "fake-calls.jsonl");
	const policyFile = path.join(dir, "build-policy.json");
	const artifacts = path.join(dir, "recovery-artifacts");
	fs.mkdirSync(artifacts, { recursive: true });
	fs.copyFileSync(pluginFile, path.join(artifacts, `dsh-mobile-remote-v${PLUGIN_VERSION}.tgz`));

	const drill = {
		dir, bare, ledger, root, tag: TAG, tagOid, carrierFile, pluginFile, stateFile, callsFile, policyFile, artifacts,
		env(extra = {}) {
			return { ...process.env, DSH_RELEASE_FAKE_STATE: stateFile, DSH_RELEASE_FAKE_CALLS: callsFile, ...extra };
		},
		readState() {
			return JSON.parse(fs.readFileSync(stateFile, "utf8"));
		},
		writeState(next) {
			fs.writeFileSync(stateFile, `${JSON.stringify(next, null, 2)}\n`);
		},
		/** workflow 的「读最新同源台账」：每次从权威 ref 拉取。 */
		pull() {
			git(ledger, "fetch", "--quiet", "origin", "release-meta");
			fs.writeFileSync(policyFile, git(ledger, "show", "FETCH_HEAD:build-policy.json") + "\n");
			return JSON.parse(fs.readFileSync(policyFile, "utf8"));
		},
		/** workflow 的 release_meta_push：commit + 非快进 push（CAS 冲突即失败）。 */
		push(action) {
			const content = fs.readFileSync(policyFile, "utf8");
			const target = path.join(ledger, "build-policy.json");
			if (fs.readFileSync(target, "utf8") === content) return false;
			fs.writeFileSync(target, content);
			git(ledger, "add", "build-policy.json");
			git(ledger, "commit", "--quiet", "-m", `release: ${action} ${TAG}`);
			execFileSync("git", ["-C", ledger, "push", "--quiet", "origin", "HEAD:release-meta"], { encoding: "utf8" });
			return true;
		},
		gate(args, { push = null } = {}) {
			drill.pull();
			const result = spawnSync(process.execPath, [GATE, ...args, "--policy", policyFile, "--root", root, "--adapters", FAKE_ADAPTERS, "--registry", "https://registry.npmjs.org", "--json"], { encoding: "utf8", env: drill.env() });
			if (push !== null) drill.push(push);
			return { ...result, payload: (() => { try { return JSON.parse(result.stdout); } catch { return null; } })() };
		},
		calls() {
			if (!fs.existsSync(callsFile)) return [];
			return fs.readFileSync(callsFile, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
		},
		publishCounts() {
			const publishes = drill.calls().filter((entry) => entry.kind === "npm.publish").map((entry) => entry.args[0]);
			return { all: publishes, carrier: publishes.filter((version) => version === CARRIER_VERSION).length, plugin: publishes.filter((version) => version === PLUGIN_VERSION).length };
		},
		/** 模拟 workflow 里的 npm publish（写计数 + registry 视图变化）。 */
		publish(version, { appVersion = null, integrity, pluginContentSha256 = null, time = true } = {}) {
			const state = drill.readState();
			if (state.npm.versions.includes(version)) return false;
			state.allowWrites = true;
			drill.writeState(state);
			createAdapters({ env: drill.env(), packageName: PACKAGE_NAME }).npm.publish(version);
			state.npm.versions.push(version);
			state.npm.metadata[version] = { version, ...(appVersion ? { appVersion } : {}), dist: { integrity }, ...(pluginContentSha256 ? { pluginContentSha256 } : {}) };
			if (time) state.npm.times = { k: "valid", value: { ...(state.npm.times?.value ?? {}), [version]: "2026-12-14T09:00:00.000Z" } };
			drill.writeState(state);
			return true;
		},
		/** 只记录一次 npm publish 请求（结果未知/不可见场景），不改变 registry 视图。 */
		publishCallOnly(version) {
			const state = drill.readState();
			state.allowWrites = true;
			drill.writeState(state);
			createAdapters({ env: drill.env(), packageName: PACKAGE_NAME }).npm.publish(version);
			const after = drill.readState();
			delete after.allowWrites;
			drill.writeState(after);
			return true;
		},
		setVisible(version, visible) {
			const state = drill.readState();
			if (visible) {
				if (!state.npm.versions.includes(version)) state.npm.versions.push(version);
			} else {
				state.npm.versions = state.npm.versions.filter((entry) => entry !== version);
			}
			drill.writeState(state);
		},
		moveTag(tag, version) {
			const state = drill.readState();
			state.allowWrites = true;
			drill.writeState(state);
			createAdapters({ env: drill.env(), packageName: PACKAGE_NAME }).npm.distTagAdd(tag, version);
			state.npm.distTags[tag] = version;
			drill.writeState(state);
		},
		intent() {
			const policy = JSON.parse(fs.readFileSync(policyFile, "utf8"));
			return policy.intents.at(-1) ?? null;
		},
	};
	return drill;
}

const INTENT_ARGS = (drill) => [
	"record-intent", "--tag", TAG, "--build", String(BUILD),
	"--carrier-file", drill.carrierFile, "--plugin-file", drill.pluginFile,
	"--manifest", path.join(drill.root, "dsh-mobile-app", "dist", "manifest.json"),
	"--run-id", String(RUN_ID), "--run-attempt", "1", "--commit", drill.tagOid,
];

function fakeGh(drill, { runStatus = "completed", expired = false } = {}) {
	const payloadDir = path.join(drill.dir, "gh-payloads");
	fs.mkdirSync(payloadDir, { recursive: true });
	const now = new Date().toISOString();
	const write = (name, content) => {
		const file = path.join(payloadDir, name);
		fs.writeFileSync(file, `${JSON.stringify(content)}\n`);
		return file;
	};
	const runFile = write("run.json", { id: RUN_ID, run_attempt: 2, status: runStatus, conclusion: "failure", head_sha: drill.tagOid, event: "push", created_at: now, updated_at: now });
	const attemptsFile = write("attempts.json", { total_count: 2, workflow_runs: [1, 2].map((attempt) => ({ run_attempt: attempt, status: runStatus, conclusion: "failure", created_at: now, updated_at: now })) });
	const runsFile = write("runs.json", { total_count: 1, workflow_runs: [{ id: RUN_ID, run_attempt: 2, status: runStatus, conclusion: "failure", head_sha: drill.tagOid, created_at: now, updated_at: now }] });
	const artifactsFile = write("artifacts.json", { total_count: 1, artifacts: [{ id: 7, name: `release-artifacts-${TAG}-${RUN_ID}`, size_in_bytes: 4096, expired, created_at: now, expires_at: now }] });
	const script = path.join(drill.dir, "fake-gh.sh");
	fs.writeFileSync(script, [
		"#!/bin/bash",
		"set -euo pipefail",
		"arg=\"$2\"",
		"case \"$arg\" in",
		`  repos/marktrue-ahu/dsh-mobile-remote/actions/runs/${RUN_ID}) cat ${runFile} ;;`,
		`  repos/marktrue-ahu/dsh-mobile-remote/actions/runs/${RUN_ID}/attempts) cat ${attemptsFile} ;;`,
		`  repos/marktrue-ahu/dsh-mobile-remote/actions/runs/${RUN_ID}/artifacts) cat ${artifactsFile} ;;`,
		`  repos/marktrue-ahu/dsh-mobile-remote/actions/runs\\?head_sha=*) cat ${runsFile} ;;`,
		"  *) echo \"unexpected gh api arg: $arg\" >&2; exit 3 ;;",
		"esac",
	].join("\n") + "\n");
	fs.chmodSync(script, 0o755);
	return script;
}

function collectEvidence(drill, ghBin, { runId = RUN_ID, toolsCommit = TOOLS_REF } = {}) {
	const out = path.join(drill.dir, "recovery-evidence.json");
	const result = spawnSync(process.execPath, [
		EVIDENCE_CLI, "collect", "--repo", "marktrue-ahu/dsh-mobile-remote", "--tag", TAG,
		"--run-id", String(runId), "--out", out, "--root", drill.ledger,
		"--gh-bin", ghBin, "--tools-commit", toolsCommit, "--json",
	], { encoding: "utf8", env: drill.env() });
	return { ...result, out, payload: (() => { try { return JSON.parse(result.stdout); } catch { return null; } })() };
}

// ── 正常路径（真实 git 账本）──────────────────────────────────────────────────────

test("#221 演练 A：正常路径（真实 git 账本 + 假 registry）——arm→publish→verified→published", (t) => {
	const drill = makeDrill(t);
	// 1) 发布前写意图（封存双产物期望）。
	assert.equal(drill.gate(INTENT_ARGS(drill), { push: "intent-submitted" }).status, 0);
	// 2) prepare（fresh）。
	const prepared = drill.gate(["prepare", "--tag", TAG]);
	assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
	assert.equal(prepared.payload.state, "fresh");
	// 3) arm carrier → 发布 carrier 一次 → 可见 → verified。
	assert.equal(drill.gate(["record-arm", "--tag", TAG, "--kind", "carrier", "--carrier-file", drill.carrierFile, "--run-id", String(RUN_ID), "--run-attempt", "1", "--tools-commit", TOOLS_REF], { push: "arm-carrier" }).status, 0);
	const carrierSri = fileIntegrity(drill.carrierFile);
	assert.equal(drill.publish(CARRIER_VERSION, { appVersion: `3.2.4+${BUILD}`, integrity: carrierSri, pluginContentSha256: PLUGIN_CONTENT_SHA }), true);
	// 可见性等待：从请求时刻开始，已经可见 → 立刻通过且零写。
	const waitedCarrier = drill.gate(["wait-visible", "--version", CARRIER_VERSION, "--requested-at", new Date().toISOString()]);
	assert.equal(waitedCarrier.status, 0, waitedCarrier.stdout + waitedCarrier.stderr);
	assert.equal(drill.gate(["record-verified", "--tag", TAG, "--kind", "carrier", "--run-id", String(RUN_ID)], { push: "verified-carrier" }).status, 0);
	// 4) arm plugin → 发布插件一次 → verified。
	assert.equal(drill.gate(["record-arm", "--tag", TAG, "--kind", "plugin", "--plugin-file", drill.pluginFile, "--run-id", String(RUN_ID), "--run-attempt", "1", "--tools-commit", TOOLS_REF], { push: "arm-plugin" }).status, 0);
	const pluginSri = fileIntegrity(drill.pluginFile);
	assert.equal(drill.publish(PLUGIN_VERSION, { integrity: pluginSri }), true);
	assert.equal(drill.gate(["record-verified", "--tag", TAG, "--kind", "plugin", "--run-id", String(RUN_ID)], { push: "verified-plugin" }).status, 0);
	// 5) 指针收敛 + 结案（真实 push 到 release-meta）。
	drill.moveTag("alpha", PLUGIN_VERSION);
	drill.moveTag("app", CARRIER_VERSION);
	const published = drill.gate(["mark-intent", "--tag", TAG, "--status", "published"], { push: "intent-published" });
	assert.equal(published.status, 0, published.stdout + published.stderr);

	// 断言：各发一次；账本 arms=2/verified=2；意图 published；标签只在最后动。
	const counts = drill.publishCounts();
	assert.equal(counts.carrier, 1);
	assert.equal(counts.plugin, 1);
	const authority = drill.pull();
	const intent = authority.intents.at(-1);
	assert.equal(intent.status, "published");
	assert.equal(intent.arms.length, 2);
	assert.equal(intent.verified.length, 2);
	const kinds = drill.calls().filter((entry) => ["npm.publish", "npm.distTagAdd"].includes(entry.kind)).map((entry) => entry.kind);
	const firstTagAdd = kinds.indexOf("npm.distTagAdd");
	assert.ok(firstTagAdd > 0 && kinds.lastIndexOf("npm.publish") < firstTagAdd, "标签只在双端发布完成后移动");
});

// ── carrier 迟到可见 → 普通重跑被拒 → 受权恢复只补插件一次 ─────────────────────────

test("#221 演练 B：carrier 迟到可见 + 受权 resume（证据/原件/一次性/零载体重发）", (t) => {
	const drill = makeDrill(t);
	assert.equal(drill.gate(INTENT_ARGS(drill), { push: "intent-submitted" }).status, 0);
	assert.equal(drill.gate(["record-arm", "--tag", TAG, "--kind", "carrier", "--carrier-file", drill.carrierFile, "--run-id", String(RUN_ID), "--run-attempt", "1", "--tools-commit", TOOLS_REF], { push: "arm-carrier" }).status, 0);
	const carrierSri = fileIntegrity(drill.carrierFile);
	assert.equal(drill.publish(CARRIER_VERSION, { appVersion: `3.2.4+${BUILD}`, integrity: carrierSri, pluginContentSha256: PLUGIN_CONTENT_SHA }), true);
	// 进程在写 verified 前被杀；随后 carrier「迟到可见」：先从 versions 消失，40 分钟后回来。
	drill.setVisible(CARRIER_VERSION, false);
	const hidden = drill.gate(["prepare", "--tag", TAG]);
	assert.equal(hidden.status, 1, "未核销 arm + fresh 视图必须阻断");
	// 恢复入口的 plan 在 carrier 未可见时也拒绝（证据可读但 registry 无正信号/核销失败）。
	drill.setVisible(CARRIER_VERSION, true);

	// 普通 tag 重跑：即使 carrier 已见也不得续发插件（R04：恢复需单独授权 + 证据）。
	const normal = drill.gate(["prepare", "--tag", TAG]);
	assert.equal(normal.status, 1);
	assert.ok(normal.payload.reasons.some((entry) => entry.code === "partial-release-needs-authorized-resume" || entry.code === "arm-unsettled"));

	// 受权恢复：先核销 carrier 并**持久推送**（旧实现在这里丢写），再采集证据、校验原件。
	const carrierStateBefore = drill.intent();
	assert.equal(carrierStateBefore.verified ?? null, null);
	const ghBin = fakeGh(drill);
	const evidence = collectEvidence(drill, ghBin);
	assert.equal(evidence.status, 0, evidence.stdout + evidence.stderr);
	// workflow 的 verify + record-verified(carrier) + push。
	const verifiedCarrier = drill.gate(["record-verified", "--tag", TAG, "--kind", "carrier", "--run-id", String(RUN_ID)], { push: "verified-carrier" });
	assert.equal(verifiedCarrier.status, 0, verifiedCarrier.stdout + verifiedCarrier.stderr);
	const persisted = drill.pull();
	assert.equal(persisted.intents.at(-1).verified.some((entry) => entry.kind === "carrier"), true, "carrier 核销必须持久化到权威账本");

	// 原封存插件字节（下载后的路径）对照 sealed 期望。
	const downloaded = path.join(drill.artifacts, `dsh-mobile-remote-v${PLUGIN_VERSION}.tgz`);
	assert.equal(drill.gate(["verify-artifact", "--tag", TAG, "--kind", "plugin", "--plugin-file", downloaded]).status, 0);
	// 恢复 plan（受权动作之一）。
	const plan = drill.gate(["recovery-plan", "--tag", TAG, "--action", "resume-plugin", "--evidence", evidence.out, "--tools-ref", TOOLS_REF]);
	assert.equal(plan.status, 0, plan.stdout + plan.stderr);
	assert.equal(plan.payload.plan, "resume-plugin");
	// --resume：证据 + 理由 + 本人确认 + 受信工具版本。
	const resumeArgs = [
		"record-intent", "--tag", TAG, "--resume", "--operator", "ops",
		"--reason", "carrier visible, plugin never dispatched after the run was killed",
		"--confirm-no-manual-publish", "维护者确认：该 tag 没有额外人工 npm publish",
		"--evidence", evidence.out, "--tools-ref", TOOLS_REF,
	];
	const resumed = drill.gate(resumeArgs, { push: "resume-authorized" });
	assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
	// 一次性：同一证据（或重新采集）第二次都拒绝。
	const resumedAgain = drill.gate(resumeArgs, { push: "resume-again" });
	assert.equal(resumedAgain.status, 1);
	assert.ok(resumedAgain.payload.reasons.some((entry) => entry.code === "recovery-already-consumed"));
	// prepare（resume 模式）→ arm plugin → 只发插件一次。
	const prepared = drill.gate(["prepare", "--tag", TAG, "--mode", "resume"]);
	assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
	assert.equal(prepared.payload.state, "partial-carrier");
	assert.equal(prepared.payload.pluginEvidence, "clear-to-resume-plugin");
	assert.equal(drill.gate(["record-arm", "--tag", TAG, "--kind", "plugin", "--plugin-file", downloaded, "--run-id", "48563212820", "--run-attempt", "1", "--tools-commit", TOOLS_REF], { push: "arm-plugin" }).status, 0);
	const pluginSri = fileIntegrity(drill.pluginFile);
	assert.equal(drill.publish(PLUGIN_VERSION, { integrity: pluginSri }), true);
	assert.equal(drill.gate(["record-verified", "--tag", TAG, "--kind", "plugin", "--run-id", "48563212820"], { push: "verified-plugin" }).status, 0);
	drill.moveTag("alpha", PLUGIN_VERSION);
	drill.moveTag("app", CARRIER_VERSION);
	const published = drill.gate(["mark-intent", "--tag", TAG, "--status", "published"], { push: "intent-published" });
	assert.equal(published.status, 0, published.stdout + published.stderr);

	const counts = drill.publishCounts();
	assert.equal(counts.carrier, 1, "carrier 恰好 1 次（恢复零载体重发）");
	assert.equal(counts.plugin, 1, "插件恰好 1 次（只补首发封存字节）");
	const authority = drill.pull();
	const intent = authority.intents.at(-1);
	assert.equal(intent.status, "published");
	assert.equal(intent.recovery.history.length, 1);
	assert.match(intent.recovery.history[0].permit, /^resume:/);
	assert.match(intent.recovery.history[0].bundleDigest, /^sha256:/);
	// 账本历史里能看到 resume 的推送（真实 git 提交数 > 初次种子）。
	const log = git(drill.ledger, "log", "--format=%s", "origin/release-meta");
	assert.match(log, /resume-authorized/);
	assert.match(log, /verified-carrier/);
});

// ── 发布后不可见 → unknown 冻结（不重发、不按未发处理）──────────────────────────────

test("#221 演练 C：发布请求结果未知 → 只读等待超时 → unknown 阻断后续发布", (t) => {
	const drill = makeDrill(t);
	assert.equal(drill.gate(INTENT_ARGS(drill), { push: "intent-submitted" }).status, 0);
	assert.equal(drill.gate(["record-arm", "--tag", TAG, "--kind", "carrier", "--carrier-file", drill.carrierFile, "--run-id", String(RUN_ID), "--run-attempt", "1", "--tools-commit", TOOLS_REF], { push: "arm-carrier" }).status, 0);
	// 请求已发出（publish 调用 1 次），但 registry 一直不可见。
	drill.publishCallOnly(CARRIER_VERSION);
	// 被杀死前没有再写任何东西：等待以 61 分钟前的请求时刻重放 → 立即到期（不真的等 60 分钟）。
	const timeout = drill.gate(["wait-visible", "--version", CARRIER_VERSION, "--requested-at", new Date(Date.now() - 61 * 60_000).toISOString()]);
	assert.equal(timeout.status, 1);
	assert.equal(timeout.payload.verdict, "unknown");
	assert.ok(timeout.payload.reasons.some((entry) => entry.code === "release-visibility-unknown"));
	// workflow 在超时后把意图标 unknown 并推送（不是 failed，也不重发）。
	const marked = drill.gate(["mark-intent", "--tag", TAG, "--status", "unknown", "--note", "carrier visibility timeout"], { push: "intent-unknown" });
	assert.equal(marked.status, 0, marked.stdout + marked.stderr);
	// 后续发布被 unknown 阻断；恢复也不能把 unknown 当未发（无证据时拒绝）。
	const blocked = drill.gate(["prepare", "--tag", TAG]);
	assert.equal(blocked.status, 1);
	assert.ok(blocked.payload.reasons.some((entry) => ["release-intent-unknown", "arm-unsettled"].includes(entry.code)));
	const planBlocked = drill.gate(["recovery-plan", "--tag", TAG, "--action", "resume-plugin", "--root", drill.root]);
	assert.equal(planBlocked.status, 1);
	assert.equal(drill.publishCounts().carrier, 1, "超时后绝不重发");
});

// ── 双包已见但通道落后 → converge 只补标签；随后有证终止另一 tag ─────────────────────

test("#221 演练 D：双包已见只补标签（零 publish）；有证 terminate 释放全局阻断", (t) => {
	const drill = makeDrill(t);
	assert.equal(drill.gate(INTENT_ARGS(drill), { push: "intent-submitted" }).status, 0);
	assert.equal(drill.gate(["record-arm", "--tag", TAG, "--kind", "carrier", "--carrier-file", drill.carrierFile, "--run-id", String(RUN_ID), "--run-attempt", "1", "--tools-commit", TOOLS_REF], { push: "arm-carrier" }).status, 0);
	const carrierSri = fileIntegrity(drill.carrierFile);
	const pluginSri = fileIntegrity(drill.pluginFile);
	assert.equal(drill.publish(CARRIER_VERSION, { appVersion: `3.2.4+${BUILD}`, integrity: carrierSri, pluginContentSha256: PLUGIN_CONTENT_SHA }), true);
	assert.equal(drill.gate(["record-verified", "--tag", TAG, "--kind", "carrier", "--run-id", String(RUN_ID)], { push: "verified-carrier" }).status, 0);
	assert.equal(drill.gate(["record-arm", "--tag", TAG, "--kind", "plugin", "--plugin-file", drill.pluginFile, "--run-id", String(RUN_ID), "--run-attempt", "1", "--tools-commit", TOOLS_REF], { push: "arm-plugin" }).status, 0);
	assert.equal(drill.publish(PLUGIN_VERSION, { integrity: pluginSri }), true);
	assert.equal(drill.gate(["record-verified", "--tag", TAG, "--kind", "plugin", "--run-id", String(RUN_ID)], { push: "verified-plugin" }).status, 0);

	// 双包已见但 app/alpha 仍落后、意图未结：普通重跑阻断；converge 只动标签。
	const normal = drill.gate(["prepare", "--tag", TAG]);
	assert.equal(normal.status, 1);
	assert.ok(normal.payload.reasons.some((entry) => entry.code === "intent-open-needs-resume"));
	const converge = drill.gate(["record-intent", "--tag", TAG, "--converge", "--operator", "ops", "--reason", "both packages visible but pointers are behind"], { push: "converge-authorized" });
	assert.equal(converge.status, 0, converge.stdout + converge.stderr);
	const repair = drill.gate(["prepare", "--tag", TAG, "--mode", "repair"]);
	assert.equal(repair.status, 0, repair.stdout + repair.stderr);
	assert.equal(repair.payload.repair, true);
	assert.equal(repair.payload.appDecision, "move");
	assert.equal(repair.payload.channelDecision, "move");
	// 模拟 workflow 的前推：只动 alpha/app，不 publish。
	const publishesBefore = drill.publishCounts().all.length;
	drill.moveTag("alpha", PLUGIN_VERSION);
	drill.moveTag("app", CARRIER_VERSION);
	const published = drill.gate(["mark-intent", "--tag", TAG, "--status", "published"], { push: "intent-published" });
	assert.equal(published.status, 0, published.stdout + published.stderr);
	assert.equal(drill.publishCounts().all.length, publishesBefore, "converge 零 publish");

	// 结案后同 tag 不可复用：再次 converge/abandon 都撞终态。
	const reused = drill.gate(["record-intent", "--tag", TAG, "--converge", "--operator", "ops", "--reason", "try to converge a terminal tag twice"]);
	assert.equal(reused.status, 1);
	assert.ok(reused.payload.reasons.some((entry) => entry.code === "release-intent-conflict"));
});

test("#221 演练 E：有证 terminate（carrier 已核验 / 插件未发）→ failed，新版本可分配", async (t) => {
	const drill = makeDrill(t);
	assert.equal(drill.gate(INTENT_ARGS(drill), { push: "intent-submitted" }).status, 0);
	assert.equal(drill.gate(["record-arm", "--tag", TAG, "--kind", "carrier", "--carrier-file", drill.carrierFile, "--run-id", String(RUN_ID), "--run-attempt", "1", "--tools-commit", TOOLS_REF], { push: "arm-carrier" }).status, 0);
	const carrierSri = fileIntegrity(drill.carrierFile);
	assert.equal(drill.publish(CARRIER_VERSION, { appVersion: `3.2.4+${BUILD}`, integrity: carrierSri, pluginContentSha256: PLUGIN_CONTENT_SHA }), true);
	assert.equal(drill.gate(["record-verified", "--tag", TAG, "--kind", "carrier", "--run-id", String(RUN_ID)], { push: "verified-carrier" }).status, 0);
	const publishesBefore = drill.publishCounts().all.length;

	const ghBin = fakeGh(drill);
	const evidence = collectEvidence(drill, ghBin);
	assert.equal(evidence.status, 0, evidence.stdout + evidence.stderr);
	// 缺确认 → 拒绝；缺证据 → 拒绝；齐备 → failed。
	const noConfirm = drill.gate(["record-intent", "--tag", TAG, "--abandon", "--operator", "ops", "--reason", "retire this tag", "--evidence", evidence.out]);
	assert.equal(noConfirm.status, 1);
	assert.ok(noConfirm.payload.reasons.some((entry) => entry.code === "recovery-confirmation-required"));
	const noEvidence = drill.gate(["record-intent", "--tag", TAG, "--abandon", "--operator", "ops", "--reason", "retire this tag", "--confirm-terminate", "维护者确认：终止该 tag 并改用新版本"]);
	assert.equal(noEvidence.status, 1);
	assert.ok(noEvidence.payload.reasons.some((entry) => entry.code === "recovery-evidence-missing"));
	const terminated = drill.gate([
		"record-intent", "--tag", TAG, "--abandon", "--operator", "ops",
		"--reason", "retire this tag: carrier verified, plugin was never dispatched",
		"--confirm-terminate", "维护者确认：终止该 tag 并改用新版本",
		"--evidence", evidence.out, "--tools-ref", TOOLS_REF,
	], { push: "terminate" });
	assert.equal(terminated.status, 0, terminated.stdout + terminated.stderr);
	const authority = drill.pull();
	const intent = authority.intents.at(-1);
	assert.equal(intent.status, "failed");
	assert.equal(intent.closedBy.action, "abandon");
	// 终止零 publish；同 tag 永久不可复用，新版本可分配。
	assert.equal(drill.publishCounts().all.length, publishesBefore);
	const sameTag = drill.gate(INTENT_ARGS(drill));
	assert.equal(sameTag.status, 1);
	assert.ok(sameTag.payload.reasons.some((entry) => entry.code === "release-intent-tag-consumed"));
	// 新版本分配（tag/坐标都新的意图）走 policy 纯函数验证语义。
	const { applyReleaseIntent } = await import("../tools/release/lib/release-policy.mjs");
	const next = applyReleaseIntent(authority, {
		tag: "v3.2.4-alpha.3", pluginVersion: "3.2.4-alpha.3", carrierVersion: "3.2.4-alpha.3-app", build: 34,
	});
	assert.equal(next.ok, true, JSON.stringify(next.reasons));
});

// ── P1-1：插件已发布可见、record-verified 前被杀 → 先核销再 converge（零 publish）──────

test("#221 演练 F：plugin armed + 双包已见 → registry 核销后 converge（含身份不符/不可见负例）", (t) => {
	const drill = makeDrill(t);
	assert.equal(drill.gate(INTENT_ARGS(drill), { push: "intent-submitted" }).status, 0);
	assert.equal(drill.gate(["record-arm", "--tag", TAG, "--kind", "carrier", "--carrier-file", drill.carrierFile, "--run-id", String(RUN_ID), "--run-attempt", "1", "--tools-commit", TOOLS_REF], { push: "arm-carrier" }).status, 0);
	const carrierSri = fileIntegrity(drill.carrierFile);
	assert.equal(drill.publish(CARRIER_VERSION, { appVersion: `3.2.4+${BUILD}`, integrity: carrierSri, pluginContentSha256: PLUGIN_CONTENT_SHA }), true);
	assert.equal(drill.gate(["record-verified", "--tag", TAG, "--kind", "carrier", "--run-id", String(RUN_ID)], { push: "verified-carrier" }).status, 0);
	assert.equal(drill.gate(["record-arm", "--tag", TAG, "--kind", "plugin", "--plugin-file", drill.pluginFile, "--run-id", String(RUN_ID), "--run-attempt", "1", "--tools-commit", TOOLS_REF], { push: "arm-plugin" }).status, 0);
	// 插件 publish 已发出但 **verified 前被杀**：先模拟「armed 且不可见」→ converge 必须冻结。
	assert.equal(drill.publishCallOnly(PLUGIN_VERSION), true);
	const frozen = drill.gate(["recovery-plan", "--tag", TAG, "--action", "converge"]);
	assert.equal(frozen.status, 1, "armed 且不可见必须冻结");
	assert.ok(frozen.payload.reasons.some((entry) => ["arm-unsettled", "recovery-not-fully-visible"].includes(entry.code)));
	// 迟到可见：registry 有该版本且 SRI == arm.sri（尚未核销）。
	const pluginSri = fileIntegrity(drill.pluginFile);
	assert.equal(drill.publish(PLUGIN_VERSION, { integrity: pluginSri }), true);
	const publishedBefore = drill.publishCounts().all.length;

	// 负例：registry 字节被改成另一份 → 禁止自动核销（不能拿身份漂移当已发布）。
	const state = drill.readState();
	state.npm.metadata[PLUGIN_VERSION].dist.integrity = fixtureIntegrity("drifted-plugin-bytes");
	drill.writeState(state);
	const driftPlan = drill.gate(["recovery-plan", "--tag", TAG, "--action", "converge"]);
	assert.equal(driftPlan.status, 1);
	assert.ok(driftPlan.payload.reasons.some((entry) => entry.code === "artifact-identity-mismatch"));
	// 恢复真实字节后放行，并给出需要先核销的臂。
	const restored = drill.readState();
	restored.npm.metadata[PLUGIN_VERSION].dist.integrity = pluginSri;
	drill.writeState(restored);
	const plan = drill.gate(["recovery-plan", "--tag", TAG, "--action", "converge"]);
	assert.equal(plan.status, 0, plan.stdout + plan.stderr);
	assert.deepEqual(plan.payload.armedKinds, ["plugin"]);
	assert.equal(plan.payload.state, "fully-published");
	assert.equal(plan.payload.pluginState, "armed");
	// resume 仍拒（不得在 armed 时补发）。
	const resumePlan = drill.gate(["recovery-plan", "--tag", TAG, "--action", "resume-plugin", "--evidence", path.join(drill.dir, "no-evidence.json")]);
	assert.equal(resumePlan.status, 1);
	assert.ok(resumePlan.payload.reasons.some((entry) => entry.code === "arm-unsettled"));

	// workflow 的核销步骤：record-verified plugin（registry 实测 SRI）并持久推送。
	const verifiedPlugin = drill.gate(["record-verified", "--tag", TAG, "--kind", "plugin", "--run-id", String(RUN_ID)], { push: "verified-plugin" });
	assert.equal(verifiedPlugin.status, 0, verifiedPlugin.stdout + verifiedPlugin.stderr);
	assert.equal(drill.pull().intents.at(-1).verified.some((entry) => entry.kind === "plugin"), true);
	// 核销后 converge 授权 + repair 决策 + 只前推标签（零 publish）。
	const converge = drill.gate(["record-intent", "--tag", TAG, "--converge", "--operator", "ops", "--reason", "plugin was published but unverified when the run died"], { push: "converge-authorized" });
	assert.equal(converge.status, 0, converge.stdout + converge.stderr);
	const repair = drill.gate(["prepare", "--tag", TAG, "--mode", "repair"]);
	assert.equal(repair.status, 0, repair.stdout + repair.stderr);
	assert.equal(repair.payload.repair, true);
	assert.equal(repair.payload.appDecision, "move");
	drill.moveTag("alpha", PLUGIN_VERSION);
	drill.moveTag("app", CARRIER_VERSION);
	const published = drill.gate(["mark-intent", "--tag", TAG, "--status", "published"], { push: "intent-published" });
	assert.equal(published.status, 0, published.stdout + published.stderr);
	assert.equal(drill.publishCounts().all.length, publishedBefore, "P1-1 修复路径零 publish");
	assert.equal(drill.pull().intents.at(-1).status, "published");
	// 账本历史里能看到「核销」与「收敛授权」两次推送，且没有第二次 publish。
	const log = git(drill.ledger, "log", "--format=%s", "origin/release-meta");
	assert.match(log, /verified-plugin/);
	assert.match(log, /converge-authorized/);
});
