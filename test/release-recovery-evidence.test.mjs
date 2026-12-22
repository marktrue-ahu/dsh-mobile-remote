// #221 R04 恢复证据采集器：只读采集 + 结构校验 + 拒绝矩阵。
//
// 断言目标：
//   1. 采集走真实命令（git ls-remote + gh api），任何非零退出都失败且不产出残缺 bundle；
//   2. bundle 摘要可复算（被改写即拒绝），tag OID / run / attempt / 同 tag 全部 run /
//      artifact 保留期 / 采集新鲜度 / 采集工具版本都参与校验；
//   3. 「插件未派发」不在本工具判定（只由 arm 账本证明），skipped 步骤不作为证据。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	buildRecoveryEvidence,
	collectRecoveryEvidence,
	recoveryEvidenceDigest,
	validateRecoveryEvidence,
} from "../tools/release/release-recovery-evidence.mjs";

const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(ROOT_DIR, "tools", "release", "release-recovery-evidence.mjs");
const TAG = "v3.2.4-alpha.2";
const RUN_ID = 48336014969;
const TOOLS_COMMIT = "d".repeat(40);
const NOW = Date.parse("2026-12-14T10:00:00Z");

function iso(ms) {
	return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function baseBundle(overrides = {}) {
	const tagOid = overrides.tagOid ?? "c".repeat(40);
	const collectedAt = overrides.collectedAt ?? iso(NOW);
	const runStatus = overrides.runStatus ?? "completed";
	const attemptStatus = overrides.attemptStatus ?? "completed";
	const runConclusion = runStatus === "completed" ? (overrides.runConclusion ?? "failure") : null;
	const artifactExpired = overrides.artifactExpired ?? false;
	const includeArtifact = overrides.includeArtifact ?? true;
	const bundle = buildRecoveryEvidence({
		repo: "marktrue-ahu/dsh-mobile-remote",
		tag: overrides.tag ?? TAG,
		tagOid,
		run: { id: overrides.runId ?? RUN_ID, run_attempt: 3, status: runStatus, conclusion: runConclusion, head_sha: overrides.headSha ?? tagOid, event: "push", created_at: collectedAt, updated_at: collectedAt },
		attempts: [
			{ run_attempt: 1, status: "completed", conclusion: "failure", created_at: collectedAt, updated_at: collectedAt },
			{ run_attempt: 2, status: "completed", conclusion: "failure", created_at: collectedAt, updated_at: collectedAt },
			{ run_attempt: 3, status: attemptStatus, conclusion: attemptStatus === "completed" ? "failure" : null, created_at: collectedAt, updated_at: collectedAt },
		],
		runsForTag: [
			{ id: overrides.runId ?? RUN_ID, run_attempt: 3, status: runStatus, conclusion: runConclusion, head_sha: overrides.headSha ?? tagOid, created_at: collectedAt, updated_at: collectedAt },
		],
		artifacts: includeArtifact ? [{ id: 7, name: `release-artifacts-${overrides.tag ?? TAG}-${RUN_ID}`, size_in_bytes: 4096, expired: artifactExpired, created_at: collectedAt, expires_at: collectedAt }] : [],
		toolsCommit: Object.hasOwn(overrides, "toolsCommit") ? overrides.toolsCommit : TOOLS_COMMIT,
		collectedAt,
		ghBin: "gh",
		command: "gh api (test)",
	});
	if (overrides.inFlight === true) {
		// 直接改字段会破坏 digest；用生产构造函数无法表达「runsForTag 有在途但 run 完成」，
		// 因此这里显式重算 digest 后再校验（模拟一份「自洽但含在途」的证据）。
		bundle.inFlight = true;
		bundle.digest = recoveryEvidenceDigest(bundle);
	}
	return bundle;
}

function expectCode(bundle, code, options = {}) {
	const result = validateRecoveryEvidence(bundle, {
		tag: TAG, runId: RUN_ID, tagOid: "c".repeat(40), toolsCommit: TOOLS_COMMIT, now: NOW, ...options,
	});
	assert.equal(result.ok, false, `预期拒绝 ${code}`);
	assert.ok(result.reasons.some((entry) => entry.code === code), `实际=${JSON.stringify(result.reasons.map((entry) => entry.code))}`);
	return result;
}

test("#221 R04 证据：自洽 bundle 通过；digest 可复算", () => {
	const bundle = baseBundle();
	const result = validateRecoveryEvidence(bundle, { tag: TAG, runId: RUN_ID, tagOid: "c".repeat(40), toolsCommit: TOOLS_COMMIT, now: NOW });
	assert.equal(result.ok, true, JSON.stringify(result.reasons));
	assert.equal(bundle.digest, recoveryEvidenceDigest(bundle));
	assert.equal(bundle.inFlight, false);
	// skipped 之类的步骤字段不参与（也不存在）——「未派发」只能来自 arm 账本。
	assert.equal(Object.keys(bundle).some((key) => /skipped/.test(key)), false);
});

test("#221 R04 证据拒绝矩阵：tag/run/在途/原件/新鲜度/工具/摘要", () => {
	expectCode(baseBundle({ tag: "v9.9.9" }), "recovery-evidence-tag-mismatch");
	expectCode(baseBundle({ tagOid: "e".repeat(40) }), "recovery-evidence-tag-oid-mismatch");
	expectCode(baseBundle({ headSha: "f".repeat(40) }), "recovery-evidence-head-sha-mismatch");
	expectCode(baseBundle({ runId: 999 }), "recovery-evidence-run-mismatch");
	expectCode(baseBundle({ runStatus: "in_progress" }), "recovery-old-run-not-terminal");
	expectCode(baseBundle({ attemptStatus: "in_progress" }), "recovery-attempt-in-flight");
	expectCode(baseBundle({ inFlight: true }), "recovery-in-flight");
	expectCode(baseBundle({ artifactExpired: true }), "recovery-artifact-expired");
	expectCode(baseBundle({ includeArtifact: false }), "recovery-artifact-missing");
	expectCode(baseBundle({ collectedAt: iso(NOW - 48 * 3600_000) }), "recovery-evidence-stale");
	expectCode(baseBundle({ toolsCommit: "e".repeat(40) }), "recovery-tools-untrusted");
	expectCode(baseBundle({ toolsCommit: null }), "recovery-tools-untrusted");
	// 摘要被改写（拼接/手改证据）→ 拒绝。
	const tampered = baseBundle();
	tampered.run.conclusion = "success";
	expectCode(tampered, "recovery-evidence-digest-mismatch");
	// 非对象/缺字段也拒绝，不抛异常。
	expectCode(null, "recovery-evidence-invalid");
	expectCode({}, "recovery-evidence-schema-unsupported");
});

// ── CLI：真实命令链（临时 git 仓库 + 假 gh）────────────────────────────────────────

function makeTempGitRepo(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-recovery-evidence-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const bare = path.join(dir, "remote.git");
	const work = path.join(dir, "work");
	const clone = path.join(dir, "tools-clone");
	const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
	execFileSync("git", ["init", "--bare", "--quiet", bare]);
	execFileSync("git", ["init", "--quiet", work]);
	git(work, "config", "user.email", "test@example.com");
	git(work, "config", "user.name", "test");
	fs.writeFileSync(path.join(work, "package.json"), `${JSON.stringify({ name: "@marktrue/dsh-mobile-remote", version: "3.2.4-alpha.2" })}\n`);
	git(work, "add", "package.json");
	git(work, "commit", "--quiet", "-m", "release 3.2.4-alpha.2");
	git(work, "tag", "-a", TAG, "-m", `release ${TAG}`);
	git(work, "remote", "add", "origin", bare);
	git(work, "push", "--quiet", "origin", `refs/tags/${TAG}`);
	// tools checkout：只需要 origin remote 供 ls-remote 使用（不需要 tag 本地存在）。
	execFileSync("git", ["clone", "--quiet", bare, clone]);
	git(clone, "remote", "set-url", "origin", bare);
	const tagOid = execFileSync("git", ["-C", work, "rev-parse", `${TAG}^{}`], { encoding: "utf8" }).trim();
	return { dir, clone, tagOid };
}

function writeFakeGh(dir, payloads, { fail = null } = {}) {
	const script = path.join(dir, "fake-gh.sh");
	const body = [
		"#!/bin/bash",
		"set -euo pipefail",
		`arg=\"$2\"`,
		`case \"$arg\" in`,
		`  repos/marktrue-ahu/dsh-mobile-remote/actions/runs/${RUN_ID}) cat ${payloads.run} ;;`,
		`  repos/marktrue-ahu/dsh-mobile-remote/actions/runs/${RUN_ID}/attempts) cat ${payloads.attempts} ;;`,
		`  repos/marktrue-ahu/dsh-mobile-remote/actions/runs/${RUN_ID}/artifacts) cat ${payloads.artifacts} ;;`,
		`  repos/marktrue-ahu/dsh-mobile-remote/actions/runs\\?head_sha=*) cat ${payloads.runs} ;;`,
		`  *) echo "unexpected gh api arg: $arg" >&2; exit 3 ;;`,
		"esac",
	];
	if (fail !== null) body.splice(2, 0, `echo "${fail}" >&2`, "exit 1");
	fs.writeFileSync(script, `${body.join("\n")}\n`);
	fs.chmodSync(script, 0o755);
	return script;
}

function writePayloads(dir, { tagOid, expired = false, withArtifact = true }) {
	const payload = (name, content) => {
		const file = path.join(dir, name);
		fs.writeFileSync(file, `${JSON.stringify(content)}\n`);
		return file;
	};
	const now = new Date().toISOString();
	return {
		run: payload("run.json", { id: RUN_ID, run_attempt: 3, status: "completed", conclusion: "failure", head_sha: tagOid, event: "push", created_at: now, updated_at: now }),
		attempts: payload("attempts.json", {
			total_count: 3,
			workflow_runs: [1, 2, 3].map((attempt) => ({ run_attempt: attempt, status: "completed", conclusion: "failure", created_at: now, updated_at: now })),
		}),
		runs: payload("runs.json", {
			total_count: 1,
			workflow_runs: [{ id: RUN_ID, run_attempt: 3, status: "completed", conclusion: "failure", head_sha: tagOid, created_at: now, updated_at: now }],
		}),
		artifacts: payload("artifacts.json", {
			total_count: withArtifact ? 1 : 0,
			artifacts: withArtifact ? [{ id: 7, name: `release-artifacts-${TAG}-${RUN_ID}`, size_in_bytes: 4096, expired, created_at: now, expires_at: now }] : [],
		}),
	};
}

test("#221 R04 采集 CLI：真实 git tag OID + gh api → bundle 通过校验（只读）", (t) => {
	const { dir, clone, tagOid } = makeTempGitRepo(t);
	const fakeGh = writeFakeGh(dir, writePayloads(dir, { tagOid }));
	const out = path.join(dir, "evidence.json");
	const result = spawnSync(process.execPath, [
		CLI, "collect", "--repo", "marktrue-ahu/dsh-mobile-remote", "--tag", TAG,
		"--run-id", String(RUN_ID), "--out", out, "--root", clone,
		"--gh-bin", fakeGh, "--tools-commit", TOOLS_COMMIT, "--json",
	], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stdout + result.stderr);
	const bundle = JSON.parse(fs.readFileSync(out, "utf8"));
	assert.equal(bundle.tagOid, tagOid, "tag OID 必须来自真实 git ls-remote（annotated tag 取 peeled commit）");
	assert.equal(bundle.inFlight, false);
	assert.equal(bundle.artifacts[0].name, `release-artifacts-${TAG}-${RUN_ID}`);
	assert.match(bundle.digest, /^sha256:/);
	assert.equal(bundle.collector.toolsCommit, TOOLS_COMMIT);
});

test("#221 R04 采集 CLI：gh 非零退出 → 失败且不产出残缺证据", (t) => {
	const { dir, clone, tagOid } = makeTempGitRepo(t);
	const fakeGh = writeFakeGh(dir, writePayloads(dir, { tagOid }), { fail: "HTTP 503" });
	const out = path.join(dir, "evidence.json");
	const result = spawnSync(process.execPath, [
		CLI, "collect", "--repo", "marktrue-ahu/dsh-mobile-remote", "--tag", TAG,
		"--run-id", String(RUN_ID), "--out", out, "--root", clone,
		"--gh-bin", fakeGh, "--tools-commit", TOOLS_COMMIT, "--json",
	], { encoding: "utf8" });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /recovery-collector-command-failed/);
	assert.equal(fs.existsSync(out), false, "不得产出残缺 bundle");
});

test("#221 R04 采集 CLI：原件过期则采集结果不可用（退出码 1，保留 bundle 供诊断）", (t) => {
	const { dir, clone, tagOid } = makeTempGitRepo(t);
	const fakeGh = writeFakeGh(dir, writePayloads(dir, { tagOid, expired: true }));
	const out = path.join(dir, "evidence.json");
	const result = spawnSync(process.execPath, [
		CLI, "collect", "--repo", "marktrue-ahu/dsh-mobile-remote", "--tag", TAG,
		"--run-id", String(RUN_ID), "--out", out, "--root", clone,
		"--gh-bin", fakeGh, "--tools-commit", TOOLS_COMMIT, "--json",
	], { encoding: "utf8" });
	assert.equal(result.status, 1);
	const summary = JSON.parse(result.stdout);
	assert.ok(summary.reasons.some((entry) => entry.code === "recovery-artifact-expired"));
	// 采集失败时仍写出 bundle 作为诊断（digest 可复算），但退出码非零。
	const bundle = JSON.parse(fs.readFileSync(out, "utf8"));
	assert.equal(bundle.digest, recoveryEvidenceDigest(bundle));
});
