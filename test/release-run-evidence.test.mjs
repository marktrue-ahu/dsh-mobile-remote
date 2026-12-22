// #220 S1.5：发布 run 证据采集器的行为级测试。
//
// 用 fixture 复现 v3.4.1 的真实 run 形状（carrier 步骤 completed、插件步骤 skipped/未开始），
// 覆盖判定规则、只读约束、gh 非零退出、digest 自校验与 CLI 退出码。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	PLUGIN_STEP_NAME,
	VERDICTS,
	buildEvidenceFromFixture,
	canonicalJson,
	collectRunEvidence,
	evidenceDigest,
	evidenceSummary,
	judgeRunEvidence,
	readEvidenceBundle,
} from "../tools/release/release-run-evidence.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(ROOT, "tools", "release", "release-run-evidence.mjs");

const TAG_COMMIT = "b".repeat(40);
const TAG_OBJECT = "a".repeat(40);

/** v3.4.1 事故 run：carrier 发布步骤跑完，插件步骤被跳过（从未开始）。 */
function v341Fixture(overrides = {}) {
	return {
		repo: "201222-L/dsh-mobile-remote",
		runId: 48336014969,
		tag: "v3.4.1",
		tagObjectOid: TAG_OBJECT,
		tagCommitOid: TAG_COMMIT,
		run: {
			id: 48336014969,
			run_attempt: 1,
			head_sha: TAG_COMMIT,
			head_branch: "v3.4.1",
			path: ".github/workflows/publish-npm.yml",
			event: "push",
			conclusion: "failure",
		},
		jobs: {
			jobs: [{
				name: "publish",
				steps: [
					{ name: "Publish carrier", started_at: "2026-12-11T14:18:42Z", completed_at: "2026-12-11T14:32:42Z", conclusion: "success" },
					// GitHub 对 skipped 步骤给 started_at=null；这正是「从未开始」的形态。
					{ name: "Publish plugin", started_at: null, completed_at: null, conclusion: "skipped" },
				],
			}],
		},
		expected: { pluginVersion: "3.4.1", carrierVersion: "3.4.1-app", build: 80 },
		collectedAt: "2026-12-12T09:00:00.000Z",
		...overrides,
	};
}

function writeFixture(dir, fixture) {
	const file = path.join(dir, "run-fixture.json");
	fs.writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`);
	return file;
}

test("#220 S1.5: v3.4.1 fixture → plugin-not-dispatched，且 bundle 记录 run/tag 绑定与步骤形状", () => {
	const bundle = buildEvidenceFromFixture(v341Fixture());
	assert.equal(bundle.verdict, VERDICTS.NOT_DISPATCHED, JSON.stringify(bundle.reasons));
	assert.equal(bundle.reasons.length, 0);
	assert.equal(bundle.headSha, TAG_COMMIT);
	assert.equal(bundle.tagCommitOid, TAG_COMMIT);
	assert.equal(bundle.tagObjectOid, TAG_OBJECT);
	assert.equal(bundle.headBranch, "v3.4.1");
	assert.equal(bundle.runId, 48336014969);
	assert.equal(bundle.runAttempt, 1);
	assert.equal(bundle.carrierStep.state, "found");
	assert.equal(bundle.carrierStep.conclusion, "success");
	assert.equal(bundle.pluginStep.state, "found");
	assert.equal(bundle.pluginStep.startedAt, null);
	assert.equal(bundle.pluginStep.conclusion, "skipped");
	assert.equal(bundle.evidenceSource, "fixture");
	assert.equal(bundle.digest, evidenceDigest(bundle));
	assert.equal(evidenceSummary(bundle).verdict, VERDICTS.NOT_DISPATCHED);
	// 摘要只给坐标与结论，不含 raw 响应。
	assert.equal(JSON.stringify(bundle).includes("runneradmin"), false);
});

test("#220 S1.5: 插件步骤已开始（任何结论）→ maybe-dispatched；缺 run/SHA 不符/步骤歧义 → indeterminate", () => {
	const started = buildEvidenceFromFixture(v341Fixture({
		jobs: { jobs: [{ name: "publish", steps: [
			{ name: "Publish carrier", started_at: "2026-12-11T14:18:42Z", completed_at: "2026-12-11T14:32:42Z", conclusion: "success" },
			{ name: "Publish plugin", started_at: "2026-12-11T14:33:00Z", completed_at: "2026-12-11T14:33:05Z", conclusion: "failure" },
		] }] },
	}));
	assert.equal(started.verdict, VERDICTS.MAYBE_DISPATCHED);

	// run 的 headSha 与 tag 指向的提交不一致（例如重打 tag 后再跑旧 run）。
	const staleRun = buildEvidenceFromFixture(v341Fixture({ tagCommitOid: "c".repeat(40) }));
	assert.equal(staleRun.verdict, VERDICTS.INDETERMINATE);
	assert.ok(staleRun.reasons.some((item) => item.code === "run-head-sha-mismatch"));

	// run 查不到（gh 返回空对象）。
	const missing = buildEvidenceFromFixture(v341Fixture({ run: {}, jobs: { jobs: [] } }));
	assert.equal(missing.verdict, VERDICTS.INDETERMINATE);
	assert.ok(missing.reasons.some((item) => item.code === "run-jobs-missing"));

	// job 名不唯一 → 无法确定是哪一次发布。
	const ambiguousJob = buildEvidenceFromFixture(v341Fixture({
		jobs: { jobs: [
			{ name: "publish", steps: [{ name: "Publish plugin", started_at: null, conclusion: "skipped" }] },
			{ name: "publish", steps: [] },
		] },
	}));
	assert.equal(ambiguousJob.verdict, VERDICTS.INDETERMINATE);
	assert.ok(ambiguousJob.reasons.some((item) => item.code === "run-job-ambiguous"));

	// 同名步骤重复 → 无法唯一定位。
	const ambiguousStep = buildEvidenceFromFixture(v341Fixture({
		jobs: { jobs: [{ name: "publish", steps: [
			{ name: PLUGIN_STEP_NAME, started_at: null, conclusion: "skipped" },
			{ name: PLUGIN_STEP_NAME, started_at: null, conclusion: "skipped" },
		] }] },
	}));
	assert.equal(ambiguousStep.verdict, VERDICTS.INDETERMINATE);
	assert.ok(ambiguousStep.reasons.some((item) => item.code === "step-ambiguous"));

	// 插件步骤名被改（不在预期名字上）→ 不能当作「未开始」放行，必须 indeterminate。
	const renamed = buildEvidenceFromFixture(v341Fixture({
		jobs: { jobs: [{ name: "publish", steps: [
			{ name: "Publish plugin (renamed)", started_at: null, conclusion: "skipped" },
		] }] },
	}));
	assert.equal(renamed.verdict, VERDICTS.INDETERMINATE);
	assert.ok(renamed.reasons.some((item) => item.code === "plugin-step-missing"));

	// 工作流路径不是发布 workflow。
	const wrongWorkflow = buildEvidenceFromFixture(v341Fixture({ run: { ...v341Fixture().run, path: ".github/workflows/ci.yml" } }));
	assert.equal(wrongWorkflow.verdict, VERDICTS.INDETERMINATE);
	assert.ok(wrongWorkflow.reasons.some((item) => item.code === "run-workflow-mismatch"));
});

test("#220 S1.5: 采集器只读且 gh 非零退出落到 indeterminate（记录退出码与哈希，不落原文）", () => {
	const calls = [];
	const runner = (program, args) => {
		calls.push({ program, args });
		const endpoint = args[1];
		if (endpoint.includes("/actions/runs/")) return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)\nTOKEN=should-not-leak" };
		return { status: 1, stdout: "", stderr: "nope" };
	};
	const bundle = collectRunEvidence({ repo: "owner/repo", runId: 42, tag: "v9.9.9", runner, collectedAt: "2026-12-12T09:00:00.000Z" });
	assert.equal(bundle.verdict, VERDICTS.INDETERMINATE);
	assert.ok(bundle.reasons.some((item) => item.code === "gh-command-failed"));
	assert.ok(bundle.reasons.some((item) => item.code === "run-jobs-missing"));
	assert.equal(bundle.evidenceSource, "gh-api");
	// 命令全部是只读 GET；且记录退出码 + 输出哈希，不记录原始输出（含可能的 token）。
	assert.ok(calls.length >= 3);
	for (const call of calls) {
		assert.equal(call.program, "gh");
		assert.equal(call.args[0], "api");
		assert.doesNotMatch(call.args[1], /rerun|dispatch|cancel|POST|PUT|DELETE/i);
	}
	for (const command of bundle.commands) {
		assert.equal(typeof command.stdoutSha256, "string");
		assert.equal(typeof command.stderrSha256, "string");
		assert.equal(JSON.stringify(command).includes("should-not-leak"), false);
	}
	assert.equal(JSON.stringify(bundle).includes("should-not-leak"), false);
});

test("#220 S1.5: 采集器按 run head_sha 与 annotated tag 解引用做绑定", () => {
	const seen = [];
	const responses = {
		"repos/o/r/actions/runs/7": JSON.stringify({ id: 7, run_attempt: 2, head_sha: TAG_COMMIT, head_branch: "v3.4.1", path: ".github/workflows/publish-npm.yml", event: "push", conclusion: "failure" }),
		"repos/o/r/actions/runs/7/jobs": JSON.stringify({ jobs: [{ name: "publish", steps: [
			{ name: "Publish carrier", started_at: "2026-12-11T14:18:42Z", completed_at: "2026-12-11T14:32:42Z", conclusion: "success" },
			{ name: "Publish plugin", started_at: null, completed_at: null, conclusion: "skipped" },
		] }] }),
		"repos/o/r/git/ref/tags/v3.4.1": JSON.stringify({ ref: "refs/tags/v3.4.1", object: { type: "tag", sha: TAG_OBJECT } }),
		[`repos/o/r/git/tags/${TAG_OBJECT}`]: JSON.stringify({ tag: "v3.4.1", object: { type: "commit", sha: TAG_COMMIT } }),
	};
	const runner = (program, args) => {
		seen.push(args[1]);
		const body = responses[args[1]];
		return body === undefined ? { status: 1, stdout: "", stderr: "404" } : { status: 0, stdout: body, stderr: "" };
	};
	const bundle = collectRunEvidence({ repo: "o/r", runId: 7, tag: "v3.4.1", runner, collectedAt: "2026-12-12T09:00:00.000Z" });
	assert.equal(bundle.verdict, VERDICTS.NOT_DISPATCHED, JSON.stringify(bundle.reasons));
	assert.equal(bundle.runAttempt, 2);
	assert.equal(bundle.tagObjectOid, TAG_OBJECT);
	assert.equal(bundle.tagCommitOid, TAG_COMMIT);
	assert.ok(seen.includes(`repos/o/r/git/tags/${TAG_OBJECT}`), "annotated tag 必须解引用到 commit");
	assert.ok(seen.every((endpoint) => !/rerun|dispatch/i.test(endpoint)));
});

test("#220 S1.5: readEvidenceBundle 重算 digest，篡改/形状非法一律拒绝", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-run-evidence-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const bundle = buildEvidenceFromFixture(v341Fixture());
	const goodFile = path.join(dir, "good.json");
	fs.writeFileSync(goodFile, `${JSON.stringify(bundle, null, 2)}\n`);
	const good = readEvidenceBundle(goodFile);
	assert.equal(good.ok, true, JSON.stringify(good.reasons));
	assert.equal(good.bundle.verdict, VERDICTS.NOT_DISPATCHED);
	assert.equal(good.digest, bundle.digest);

	// 篡改任意字段但不改 digest → 重算不符。
	const tamperedFile = path.join(dir, "tampered.json");
	fs.writeFileSync(tamperedFile, `${JSON.stringify({ ...bundle, pluginStep: { ...bundle.pluginStep, startedAt: "2026-12-11T14:33:00Z" } }, null, 2)}\n`);
	const tampered = readEvidenceBundle(tamperedFile);
	assert.equal(tampered.ok, false);
	assert.ok(tampered.reasons.some((item) => item.code === "evidence-digest-mismatch"));

	// 团队手写一个「自洽」的 bundle（digest 也对）——形状校验仍要求权威坐标字段。
	const forged = { ...bundle, evidenceSource: "fixture", digest: undefined };
	forged.digest = evidenceDigest(forged);
	const forgedFile = path.join(dir, "forged.json");
	fs.writeFileSync(forgedFile, `${JSON.stringify(forged, null, 2)}\n`);
	assert.equal(readEvidenceBundle(forgedFile).ok, true, "自洽 bundle 形状合法（伪造靠消费方的来源与复核约束拦截）");
	assert.equal(forged.evidenceSource, "fixture");

	const badFile = path.join(dir, "bad.json");
	fs.writeFileSync(badFile, "{not json");
	const bad = readEvidenceBundle(badFile);
	assert.equal(bad.ok, false);
	assert.equal(bad.reasons[0].code, "evidence-unreadable");
});

test("#220 S1.5: CLI from-json/verify 的退出码与 digest 自校验", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-run-evidence-cli-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const fixtureFile = writeFixture(dir, v341Fixture());
	const outFile = path.join(dir, "bundle.json");
	const made = spawnSync(process.execPath, [CLI, "from-json", "--file", fixtureFile, "--out", outFile], { encoding: "utf8" });
	assert.equal(made.status, 0, made.stderr);
	const bundle = JSON.parse(fs.readFileSync(outFile, "utf8"));
	assert.equal(bundle.verdict, VERDICTS.NOT_DISPATCHED);

	const verified = spawnSync(process.execPath, [CLI, "verify", "--file", outFile, "--json"], { encoding: "utf8" });
	assert.equal(verified.status, 0, verified.stderr);
	assert.equal(JSON.parse(verified.stdout).ok, true);

	// maybe-dispatched 的 bundle：verify 以 2 表示「不确定/不可用」，不是 0。
	const maybeFixture = writeFixture(dir, v341Fixture({
		jobs: { jobs: [{ name: "publish", steps: [
			{ name: "Publish plugin", started_at: "2026-12-11T14:33:00Z", completed_at: "2026-12-11T14:33:05Z", conclusion: "failure" },
		] }] },
	}));
	const maybeOut = path.join(dir, "maybe.json");
	assert.equal(spawnSync(process.execPath, [CLI, "from-json", "--file", maybeFixture, "--out", maybeOut]).status, 0);
	const maybeVerify = spawnSync(process.execPath, [CLI, "verify", "--file", maybeOut], { encoding: "utf8" });
	assert.equal(maybeVerify.status, 2);

	// 用法错误：缺 --file。
	assert.equal(spawnSync(process.execPath, [CLI, "verify"], { encoding: "utf8" }).status, 1);
	assert.equal(spawnSync(process.execPath, [CLI, "from-json"], { encoding: "utf8" }).status, 1);
	assert.equal(spawnSync(process.execPath, [CLI, "bogus"], { encoding: "utf8" }).status, 1);
});

test("#220 S1.5: canonicalJson 与 digest 对键序不敏感", () => {
	const a = { b: 1, a: [2, { d: 4, c: 3 }] };
	const b = { a: [2, { c: 3, d: 4 }], b: 1 };
	assert.equal(canonicalJson(a), canonicalJson(b));
	assert.equal(evidenceDigest({ ...a }), evidenceDigest({ ...b }));
	// judgeRunEvidence 直接调用（不经 fixture）也产出 digest。
	const bundle = judgeRunEvidence({ repo: "o/r", runId: 1, tag: "v1.0.0", tagCommitOid: TAG_COMMIT, run: {}, jobs: { jobs: [] }, expected: {} });
	assert.equal(bundle.verdict, VERDICTS.INDETERMINATE);
	assert.equal(bundle.digest, evidenceDigest(bundle));
});

test("#220 S2-lite：真实 API 形状（job 显示名/skipped 带时间/多 attempt）→ indeterminate，只能诊断", () => {
	// 复审用真实事故 run 复演：job.name 是 "Build, verify, and publish npm packages"，
	// skipped 步骤仍有 started_at/completed_at；这类元数据不能证明「插件未派发」。
	const real = v341Fixture({
		jobs: { jobs: [{
			name: "Build, verify, and publish npm packages",
			steps: [
				{ name: "Publish carrier", started_at: "2026-12-10T14:00:00Z", completed_at: "2026-12-10T14:32:42Z", conclusion: "success" },
				{ name: "Publish plugin", started_at: "2026-12-10T14:32:45Z", completed_at: "2026-12-10T14:32:45Z", conclusion: "skipped" },
			],
		}] },
	});
	const bundle = buildEvidenceFromFixture(real);
	assert.equal(bundle.verdict, VERDICTS.INDETERMINATE, "真实 UI 元数据不得被当成未发证明");
	assert.ok(bundle.reasons.some((item) => item.code === "run-job-ambiguous"));
	// 授权路径不再消费该模块：release-gate 源码里不得出现 evidence bundle 依赖。
	const gateSource = fs.readFileSync(path.join(ROOT, "tools", "release", "release-gate.mjs"), "utf8");
	assert.doesNotMatch(gateSource, /from "\.\/release-run-evidence\.mjs"/, "release-gate 不得 import 诊断采集器");
	assert.doesNotMatch(gateSource, /readEvidenceBundle\s*\(/, "release-gate 不得读取 evidence bundle");
});
