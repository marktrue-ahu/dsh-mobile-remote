#!/usr/bin/env node
// 发布恢复证据采集器（#221 R04 / R06）。
//
// 目的：把「这次发布到底发生过什么」从**多个独立来源**采集成一个可校验的 bundle：
//   - GitHub Actions 的 run / attempts / 同一 tag 的全部 run（旧运行是否终止、是否还有在途）；
//   - 不可变 artifact（首次封存原件是否仍在 90 天保留期内）；
//   - tag 对象的 OID（tag → commit 的绑定）。
//
// 三条硬约束：
//   1. **只读**：只调用 `gh api`（GET）与 `git ls-remote`，绝不 rerun/dispatch/publish；
//   2. **不从 skipped 步骤推断「未派发」**：`skipped` 只作为展示字段；「插件未派发」只能由
//      我们自己的 arm 账本证明（release-gate 校验）。本工具不产出 any「not-dispatched」结论；
//   3. 任何 `gh`/`git` 非零退出 → 直接失败，绝不静默产出残缺证据。
//
// CLI：
//   node tools/release/release-recovery-evidence.mjs collect --repo OWNER/REPO --tag vX.Y.Z[-pre]
//        --run-id N --out FILE [--root DIR] [--tools-commit SHA] [--gh-bin gh]
//        [--max-age-minutes 1440] [--json]
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isRfc3339Utc } from "./lib/release-policy.mjs";

export const RECOVERY_EVIDENCE_SCHEMA = 1;
export const RECOVERY_EVIDENCE_KIND = "release-recovery-evidence";
/** 证据新鲜度上限：默认 24 小时（更旧的证据不能授权一次新的恢复写）。 */
export const DEFAULT_MAX_AGE_MINUTES = 24 * 60;

const SHA1_OR_SHA256_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

function stableJson(value) {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

/** bundle 摘要（排除 digest 自身），用于「同一份证据只能消费一次」与防篡改。 */
export function recoveryEvidenceDigest(bundle) {
	const { digest: _ignored, ...rest } = bundle ?? {};
	return `sha256:${crypto.createHash("sha256").update(stableJson(rest)).digest("hex")}`;
}

/** 采集器内部错误：稳定 code + 详情（workflow 只打印 code）。 */
export class RecoveryEvidenceError extends Error {
	constructor(code, detail = "") {
		super(`${code}${detail ? `: ${detail}` : ""}`);
		this.code = code;
		this.detail = detail;
	}
}

function runCommand(command, args, { cwd = undefined, env = process.env } = {}) {
	const result = spawnSync(command, args, { cwd, env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
	if (result.error) throw new RecoveryEvidenceError("recovery-collector-command-failed", `${command}: ${result.error.message}`);
	if (result.status !== 0) {
		const stderr = String(result.stderr ?? "").trim().split("\n").slice(-2).join(" ");
		throw new RecoveryEvidenceError("recovery-collector-command-failed", `${command} ${args[0] ?? ""} exited ${result.status}: ${stderr}`);
	}
	return String(result.stdout ?? "");
}

function ghApi(ghBin, args, env) {
	const output = runCommand(ghBin, ["api", ...args], { env });
	try {
		return JSON.parse(output);
	} catch (error) {
		throw new RecoveryEvidenceError("recovery-collector-gh-json-invalid", String(error?.message ?? error));
	}
}

/** tag → commit OID（annotated tag 取 `^{}` 的 peeled commit）。 */
export function resolveTagOid({ tag, root = process.cwd(), remote = "origin", env = process.env }) {
	if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/.test(String(tag ?? ""))) {
		throw new RecoveryEvidenceError("recovery-tag-invalid", String(tag));
	}
	const output = runCommand("git", ["-C", root, "ls-remote", remote, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { env });
	const entries = new Map();
	for (const line of output.split(/\r?\n/)) {
		const match = /^([0-9a-f]{40})\t(.+)$/.exec(line.trim());
		if (match) entries.set(match[2], match[1]);
	}
	const peeled = entries.get(`refs/tags/${tag}^{}`);
	const direct = entries.get(`refs/tags/${tag}`);
	const oid = peeled ?? direct;
	if (!oid || !FULL_SHA_RE.test(oid)) {
		throw new RecoveryEvidenceError("recovery-tag-not-found", `${remote}:refs/tags/${tag}`);
	}
	return { oid, objectType: peeled ? "annotated" : "lightweight" };
}

function normalizeRun(raw) {
	return {
		runId: raw?.id ?? null,
		runAttempt: raw?.run_attempt ?? null,
		status: raw?.status ?? null,
		conclusion: raw?.conclusion ?? null,
		headSha: raw?.head_sha ?? null,
		event: raw?.event ?? null,
		createdAt: raw?.created_at ?? null,
		updatedAt: raw?.updated_at ?? null,
	};
}

function normalizeAttempt(raw) {
	return {
		attempt: raw?.run_attempt ?? null,
		status: raw?.status ?? null,
		conclusion: raw?.conclusion ?? null,
		createdAt: raw?.created_at ?? null,
		updatedAt: raw?.updated_at ?? null,
	};
}

function normalizeArtifact(raw) {
	return {
		id: raw?.id ?? null,
		name: raw?.name ?? null,
		sizeInBytes: raw?.size_in_bytes ?? null,
		expired: raw?.expired ?? null,
		createdAt: raw?.created_at ?? null,
		expiresAt: raw?.expires_at ?? null,
	};
}

/**
 * 组装 bundle（纯函数；采集只由 collectRecoveryEvidence 完成）。
 * 不产生「是否派发」结论：只记录客观状态（completed / inFlight / artifact 是否可用）。
 */
export function buildRecoveryEvidence({
	repo,
	tag,
	tagOid,
	run,
	attempts,
	runsForTag,
	artifacts,
	toolsCommit = null,
	collectedAt = new Date().toISOString(),
	ghBin = "gh",
	command = null,
	tagObjectType = null,
}) {
	if (typeof repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
		throw new RecoveryEvidenceError("recovery-repo-invalid", String(repo));
	}
	if (typeof tagOid !== "string" || !FULL_SHA_RE.test(tagOid)) {
		throw new RecoveryEvidenceError("recovery-tag-oid-invalid", String(tagOid));
	}
	if (!isRfc3339Utc(collectedAt)) {
		throw new RecoveryEvidenceError("recovery-collected-at-invalid", String(collectedAt));
	}
	const runEntry = normalizeRun(run);
	const attemptEntries = (Array.isArray(attempts) ? attempts : []).map(normalizeAttempt).sort((a, b) => (a.attempt ?? 0) - (b.attempt ?? 0));
	const runEntries = (Array.isArray(runsForTag) ? runsForTag : []).map(normalizeRun).sort((a, b) => (a.runId ?? 0) - (b.runId ?? 0));
	const artifactEntries = (Array.isArray(artifacts) ? artifacts : []).map(normalizeArtifact).sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
	const inFlight = runEntry.status !== "completed"
		|| attemptEntries.some((entry) => entry.status !== "completed")
		|| runEntries.some((entry) => entry.status !== "completed");
	const bundle = {
		schema: RECOVERY_EVIDENCE_SCHEMA,
		kind: RECOVERY_EVIDENCE_KIND,
		source: "gh-api+git-ls-remote",
		collectedAt,
		collector: {
			version: 1,
			toolsCommit: toolsCommit,
			ghBin,
			command: command ?? null,
		},
		repo,
		tag,
		tagOid,
		...(tagObjectType === null ? {} : { tagObjectType }),
		run: runEntry,
		attempts: attemptEntries,
		runsForTag: runEntries,
		artifacts: artifactEntries,
		inFlight,
	};
	return { ...bundle, digest: recoveryEvidenceDigest(bundle) };
}

/** 真正采集（只读）。任何 gh/git 失败都抛出，不产出残缺 bundle。 */
export function collectRecoveryEvidence({
	repo,
	tag,
	runId,
	root = process.cwd(),
	toolsCommit = null,
	ghBin = process.env.DSH_GH_BIN || "gh",
	collectedAt = new Date().toISOString(),
	env = process.env,
	remote = "origin",
} = {}) {
	if (!Number.isSafeInteger(runId) || runId <= 0) {
		throw new RecoveryEvidenceError("recovery-run-id-invalid", String(runId));
	}
	const { oid: tagOid, objectType } = resolveTagOid({ tag, root, remote, env });
	const run = ghApi(ghBin, [`repos/${repo}/actions/runs/${runId}`], env);
	if (Number(run?.id) !== runId) {
		throw new RecoveryEvidenceError("recovery-run-not-found", `${repo} run ${runId}`);
	}
	const attemptsPayload = ghApi(ghBin, [`repos/${repo}/actions/runs/${runId}/attempts`], env);
	const runsPayload = ghApi(ghBin, [`repos/${repo}/actions/runs?head_sha=${tagOid}&per_page=100`], env);
	const artifactsPayload = ghApi(ghBin, [`repos/${repo}/actions/runs/${runId}/artifacts`], env);
	for (const [label, payload] of [["attempts", attemptsPayload], ["runsForTag", runsPayload], ["artifacts", artifactsPayload]]) {
		if (payload === null || typeof payload !== "object" || !Array.isArray(payload.workflow_runs ?? payload.artifacts)) {
			throw new RecoveryEvidenceError("recovery-collector-gh-shape-invalid", label);
		}
	}
	const bundle = buildRecoveryEvidence({
		repo,
		tag,
		tagOid,
		run,
		attempts: attemptsPayload.workflow_runs,
		runsForTag: runsPayload.workflow_runs,
		artifacts: artifactsPayload.artifacts,
		toolsCommit,
		collectedAt,
		ghBin,
		command: `gh api repos/${repo}/actions/runs/${runId} (+attempts,+runs,+artifacts)`,
		tagObjectType: objectType,
	});
	return bundle;
}

// ── 校验（release-gate 在 --resume/--terminate 前调用）────────────────────────────

/**
 * 校验恢复证据是否足以支撑**一次释放型写**。
 *
 * 注意：本函数**不**判断「插件未派发」——那只能来自 arm 账本。这里回答的是：
 *   - 旧运行是否已终止、是否有在途 run/attempt（R04/R06）；
 *   - 证据是否确实对应本次 tag/run（tag OID 绑定）且新鲜；
 *   - 首次封存原件是否仍在 90 天保留期内（artifact 未过期）；
 *   - 采集工具版本是否就是受信版本；
 *   - 是否有人在维护者确认之外做了额外人工发布（`--confirm-no-manual-publish` 由调用方记录）。
 *
 * @returns {{ok:boolean, reasons:object[]}}
 */
export function validateRecoveryEvidence(evidence, {
	tag,
	runId,
	tagOid = null,
	toolsCommit = null,
	requireArtifact = true,
	maxAgeMinutes = DEFAULT_MAX_AGE_MINUTES,
	now = Date.now(),
} = {}) {
	const reasons = [];
	const push = (code, detail) => reasons.push({ code, detail });
	if (evidence === null || typeof evidence !== "object" || Array.isArray(evidence)) {
		return { ok: false, reasons: [{ code: "recovery-evidence-invalid", detail: "证据必须是对象" }] };
	}
	if (evidence.schema !== RECOVERY_EVIDENCE_SCHEMA) push("recovery-evidence-schema-unsupported", String(evidence.schema));
	if (evidence.kind !== RECOVERY_EVIDENCE_KIND) push("recovery-evidence-kind-invalid", String(evidence.kind));
	if (typeof evidence.digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(evidence.digest)) {
		push("recovery-evidence-digest-missing", String(evidence.digest));
	} else if (evidence.digest !== recoveryEvidenceDigest(evidence)) {
		push("recovery-evidence-digest-mismatch", "证据内容与 digest 不符（被改写或拼接）");
	}
	if (evidence.tag !== tag) push("recovery-evidence-tag-mismatch", `evidence.tag=${evidence.tag} 期望=${tag}`);
	if (typeof evidence.tagOid !== "string" || !FULL_SHA_RE.test(evidence.tagOid)) {
		push("recovery-evidence-tag-oid-invalid", String(evidence.tagOid));
	} else if (tagOid !== null && evidence.tagOid !== tagOid) {
		push("recovery-evidence-tag-oid-mismatch", `evidence=${evidence.tagOid} remote=${tagOid}`);
	}
	// 证据必须对应**首发 run**（intent 记录的 runId），不能拿别的 run 冒充。
	if (!Number.isSafeInteger(runId) || runId <= 0) push("recovery-run-id-invalid", String(runId));
	if (evidence.run === null || typeof evidence.run !== "object") {
		push("recovery-evidence-run-missing", "缺少 run 对象");
	} else {
		if (Number(evidence.run.runId) !== runId) push("recovery-evidence-run-mismatch", `evidence.run=${evidence.run.runId} 期望=${runId}`);
		if (evidence.run.status !== "completed") push("recovery-old-run-not-terminal", `run.status=${evidence.run.status}`);
		if (evidence.run.headSha !== evidence.tagOid) {
			push("recovery-evidence-head-sha-mismatch", `run.headSha=${evidence.run.headSha} tagOid=${evidence.tagOid}`);
		}
		if (!["success", "failure", "cancelled", "timed_out", "action_required", "stale", "startup_failure"].includes(String(evidence.run.conclusion))) {
			push("recovery-old-run-conclusion-missing", `run.conclusion=${JSON.stringify(evidence.run.conclusion)}`);
		}
	}
	if (!Array.isArray(evidence.attempts) || evidence.attempts.length === 0) {
		push("recovery-attempts-missing", "无法证明每一个 attempt 都已终止");
	} else {
		for (const attempt of evidence.attempts) {
			if (attempt?.status !== "completed") push("recovery-attempt-in-flight", `attempt=${attempt?.attempt} status=${attempt?.status}`);
			if (!["success", "failure", "cancelled", "timed_out", "action_required", "stale", "startup_failure"].includes(String(attempt?.conclusion))) {
				push("recovery-attempt-conclusion-missing", `attempt=${attempt?.attempt} conclusion=${JSON.stringify(attempt?.conclusion)}`);
			}
		}
	}
	if (!Array.isArray(evidence.runsForTag) || evidence.runsForTag.length === 0) {
		push("recovery-runs-for-tag-missing", "缺少同一 tag 的 run 历史");
	} else {
		const self = evidence.runsForTag.filter((entry) => Number(entry?.runId) === runId);
		if (self.length === 0) push("recovery-runs-for-tag-missing-self", `run ${runId} 不在同一 tag 的 run 历史中`);
		for (const entry of evidence.runsForTag) {
			if (entry?.status !== "completed") push("recovery-run-in-flight", `run=${entry?.runId} status=${entry?.status}`);
			if (entry?.headSha !== evidence.tagOid) push("recovery-run-head-mismatch", `run=${entry?.runId} headSha=${entry?.headSha} tagOid=${evidence.tagOid}`);
		}
	}
	if (evidence.inFlight !== false) push("recovery-in-flight", `inFlight=${JSON.stringify(evidence.inFlight)}：存在未终止的 run/attempt，禁止释放型写`);
	const collectedAtMs = typeof evidence.collectedAt === "string" && isRfc3339Utc(evidence.collectedAt) ? Date.parse(evidence.collectedAt) : NaN;
	if (!Number.isSafeInteger(collectedAtMs)) {
		push("recovery-collected-at-invalid", String(evidence.collectedAt));
	} else if (now - collectedAtMs > maxAgeMinutes * 60_000) {
		push("recovery-evidence-stale", `采集于 ${evidence.collectedAt}，超过 ${maxAgeMinutes} 分钟`);
	}
	const tools = evidence.collector?.toolsCommit ?? null;
	if (toolsCommit !== null) {
		if (tools !== toolsCommit) push("recovery-tools-untrusted", `evidence.collector.toolsCommit=${JSON.stringify(tools)} 期望=${toolsCommit}`);
	} else if (typeof tools !== "string" || !FULL_SHA_RE.test(tools)) {
		push("recovery-tools-untrusted", `evidence.collector.toolsCommit=${JSON.stringify(tools)} 必须是 40 位提交 SHA`);
	}
	if (requireArtifact) {
		const expectedName = `release-artifacts-${tag}-${runId}`;
		const artifacts = Array.isArray(evidence.artifacts) ? evidence.artifacts : [];
		const sealed = artifacts.find((entry) => entry?.name === expectedName);
		if (!sealed) {
			push("recovery-artifact-missing", `缺少首次封存原件 ${expectedName}（90 天保留期内不可得 → 拒绝恢复）`);
		} else if (sealed.expired !== false) {
			push("recovery-artifact-expired", `${expectedName} expired=${JSON.stringify(sealed.expired)}`);
		}
	}
	return { ok: reasons.length === 0, reasons };
}

// ── CLI ─────────────────────────────────────────────────────────────────────────────

const USAGE = `用法:
  node tools/release/release-recovery-evidence.mjs collect --repo OWNER/REPO --tag vX.Y.Z[-pre]
        --run-id N --out FILE [--root DIR] [--tools-commit SHA] [--gh-bin gh]
        [--max-age-minutes 1440] [--json]
        [--verify-only --file FILE [--tag-oid SHA]]   # 只校验已有 bundle（不采集）
  （只读：gh api + git ls-remote；失败即退出，不产出残缺证据）`;

function parseArgs(argv) {
	const options = { command: argv[0] ?? "", repo: null, tag: null, runId: null, out: null, root: process.cwd(), toolsCommit: null, ghBin: process.env.DSH_GH_BIN || "gh", maxAgeMinutes: DEFAULT_MAX_AGE_MINUTES, json: false, file: null, tagOid: null };
	for (let index = 1; index < argv.length; index += 1) {
		const arg = argv[index];
		const next = () => argv[++index];
		switch (arg) {
			case "--repo": options.repo = next(); break;
			case "--tag": options.tag = next(); break;
			case "--run-id": options.runId = Number.parseInt(next(), 10); break;
			case "--out": options.out = path.resolve(next()); break;
			case "--root": options.root = path.resolve(next()); break;
			case "--tools-commit": options.toolsCommit = next(); break;
			case "--gh-bin": options.ghBin = next(); break;
			case "--max-age-minutes": options.maxAgeMinutes = Number.parseInt(next(), 10); break;
			case "--file": options.file = path.resolve(next()); break;
			case "--tag-oid": options.tagOid = next(); break;
			case "--verify-only": options.command = "verify-only"; break;
			case "--json": options.json = true; break;
			case "--help": case "-h": options.command = "--help"; break;
			default: throw new Error(`未知参数: ${arg}`);
		}
	}
	return options;
}

export function main(argv) {
	let options;
	try {
		options = parseArgs(argv);
	} catch (error) {
		console.error(`FAIL recovery-evidence-cli-invalid: ${String(error?.message ?? error)}`);
		console.error(USAGE);
		return 2;
	}
	if (options.command === "--help" || options.command === "") {
		console.log(USAGE);
		return 0;
	}
	try {
		if (options.command === "verify-only") {
			if (!options.file) throw new RecoveryEvidenceError("recovery-evidence-file-missing", "--verify-only 需要 --file");
			const evidence = JSON.parse(fs.readFileSync(options.file, "utf8"));
			const result = validateRecoveryEvidence(evidence, {
				tag: options.tag,
				runId: options.runId,
				tagOid: options.tagOid,
				toolsCommit: options.toolsCommit,
				maxAgeMinutes: options.maxAgeMinutes,
			});
			process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
			return result.ok ? 0 : 1;
		}
		if (options.command !== "collect") throw new RecoveryEvidenceError("recovery-evidence-command-invalid", options.command);
		if (!options.out) throw new RecoveryEvidenceError("recovery-evidence-out-missing", "--out 必填");
		const bundle = collectRecoveryEvidence({
			repo: options.repo,
			tag: options.tag,
			runId: options.runId,
			root: options.root,
			toolsCommit: options.toolsCommit,
			ghBin: options.ghBin,
		});
		const validation = validateRecoveryEvidence(bundle, {
			tag: options.tag,
			runId: options.runId,
			toolsCommit: options.toolsCommit,
			maxAgeMinutes: options.maxAgeMinutes,
		});
		fs.writeFileSync(options.out, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
		const summary = { ok: validation.ok, reasons: validation.reasons, out: options.out, digest: bundle.digest, inFlight: bundle.inFlight, tagOid: bundle.tagOid, artifactCount: bundle.artifacts.length };
		process.stdout.write(options.json ? `${JSON.stringify(summary, null, 2)}\n` : `evidence written: ${options.out} digest=${bundle.digest} inFlight=${bundle.inFlight}\n`);
		return validation.ok ? 0 : 1;
	} catch (error) {
		const code = error instanceof RecoveryEvidenceError ? error.code : "recovery-evidence-crashed";
		console.error(`FAIL ${code}: ${String(error?.message ?? error)}`);
		return 1;
	}
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) : false;
if (invoked) process.exit(main(process.argv.slice(2)));
