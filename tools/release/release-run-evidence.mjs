#!/usr/bin/env node
// 发布 run 证据采集器（#220 S1.5，新文件）。
//
// ⚠️ #220 S2-lite 起**降级为只读诊断工具**：它依赖 GitHub UI 的 job/step 元数据，而真实 API
// 里 job 显示名不是 `publish`、被判 skipped 的步骤仍有起止时间、同一 run 有多个 attempt，
// 因此真实事故只能得到 `indeterminate`——它能做到「不误放行」，但**不能**作为恢复授权证据。
// 恢复授权已改为以我们自己的 arm 账本为准（tools/release/release-gate.mjs record-arm / record-verified，
// docs/10-release.md §10.3）。release-gate 不再读取本模块的任何输出。
//
//
// 目的：把「插件发布请求是否已经发出」从「猜」变成**可复核的事实**。S1 之后，
// 「carrier 已可见、插件未发」的部分发布状态没有出口（published 要双 integrity，
// failed 要证两端未发）；本模块用 GitHub 发布 run 的步骤记录 + tag 指向的提交 +
// 发布前封存的产物期望，产出一个带 `verdict` 的证据 bundle，供 record-intent 的
// `--resume` / `--abandon` 两条一次性出口使用。
//
// 证据强度（审查会挑这一段，先写清楚）：
//   1. **来源是权威接口**：只调用 `gh api repos/<repo>/actions/runs/<id>`、
//      `.../jobs`、`git/ref/tags/<tag>`、`git/tags/<sha>` 这些 GET 端点；绝不调用
//      rerun/dispatch（CLI 里有显式拒绝，测试也断言命令里没有写端点）。bundle 记录
//      每次调用的 argv、退出码与 stdout/stderr 的 sha256（不落原文，避免日志泄露）。
//   2. **run ↔ tag 绑定**：要求 `run.head_sha` 等于 tag 解引用后的 commit OID（annotated
//      tag 会先 `git/tags/<oid>` 解到 `object.sha`），并要求 `run.head_branch === tag`、
//      `run.path` 指向发布 workflow。任何一项不成立 → `indeterminate`。
//   3. **步骤唯一性**：按**精确步骤名**在**唯一 job** 里定位。job 不唯一、步骤重名、
//      步骤缺失（对 carrier 而言）都按 `indeterminate` 处理，绝不按「名字包含」猜。
//   4. **gh 非零退出 → indeterminate**：退出码与哈希进 bundle，`reasons` 里给稳定码，
//      不静默重试、不降级成「没发」。
//   5. **本机能不能伪造**：能。bundle 是普通 JSON，本机日志/手写文件都能造出同样的
//      字段。因此 bundle 的价值是**可复核**（同样的命令可重跑、同样的输入可复算 sha256、
//      与 intent 坐标可交叉核对），不是密码学证明。所以：
//        - 出口默认只接受 `evidenceSource:"gh-api"` 的 bundle；`--from-json`/fixture
//          产物标记为 `fixture`，只能配合显式 `--allow-fixture-evidence` 用于事故复盘
//          与测试，生产出口会拒绝；
//        - bundle 记录 `digest`（见下），消费方会把它写进 release-meta 的 recovery
//          记录，事后可用同一命令重放并比对；
//        - 真正不可伪造的证明（OIDC/受信控制面签名）属于 S3，本模块不声称提供。
//
// 判定规则（写进 bundle.verdict）：
//   - `plugin-not-dispatched`：插件发布步骤**从未开始**（步骤不存在，或存在但
//     startedAt 为空且 conclusion 为 skipped/空），且 run headSha 与 tag commit 一致，
//     且调用方给出的 tag/plugin/carrier/build 坐标与 tag 不一致时由调用方另行拒绝；
//   - `plugin-maybe-dispatched`：插件步骤已开始（不论 conclusion）；
//   - `indeterminate`：run 查不到、SHA 不符、job/步骤无法唯一定位、gh 非零退出等。
//
// CLI（只读；`--from-json` 为离线复盘/测试）：
//   node tools/release/release-run-evidence.mjs collect --repo OWNER/REPO --run-id ID --tag vX.Y.Z
//        [--out FILE] [--json]
//   node tools/release/release-run-evidence.mjs from-json --file RUN_FIXTURE.json [--out FILE] [--json]
//   node tools/release/release-run-evidence.mjs verify --file BUNDLE.json [--json]
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RUN_EVIDENCE_SCHEMA = 1;
export const RUN_EVIDENCE_KIND = "release-run-evidence";
export const WORKFLOW_FILE = "publish-npm.yml";
export const CARRIER_STEP_NAME = "Publish carrier";
export const PLUGIN_STEP_NAME = "Publish plugin";
export const JOB_NAME = "publish";
export const VERDICTS = Object.freeze({
	NOT_DISPATCHED: "plugin-not-dispatched",
	MAYBE_DISPATCHED: "plugin-maybe-dispatched",
	INDETERMINATE: "indeterminate",
});

const RFC3339_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

function sha256(text) {
	return crypto.createHash("sha256").update(String(text ?? "")).digest("hex");
}

function isRfc3339Utc(value) {
	if (typeof value !== "string" || !RFC3339_UTC_RE.test(value)) return false;
	return Number.isFinite(Date.parse(value));
}

/** 递归键序稳定的 JSON（digest 必须与键顺序无关）。 */
export function canonicalJson(value) {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

/** bundle 摘要：**排除 digest 字段本身**后对规范化 JSON 求 sha256。 */
export function evidenceDigest(bundle) {
	const { digest: _ignored, ...rest } = bundle ?? {};
	return sha256(canonicalJson(rest));
}

/** 只读端点白名单：任何写端点（rerun/dispatch/cancel/approve）都不允许出现。 */
const FORBIDDEN_ENDPOINT_RE = /\b(rerun|dispatch|cancel|approve|delete|post|put|patch)\b|--method\s+(POST|PUT|PATCH|DELETE)/i;

function apiGet(runner, { repo, endpoint }) {
	if (FORBIDDEN_ENDPOINT_RE.test(endpoint)) {
		throw new Error(`拒绝非只读端点：${endpoint}`);
	}
	const args = ["api", endpoint, "-H", "Accept: application/vnd.github+json"];
	const result = runner("gh", args);
	return {
		command: { program: "gh", args, exitCode: result.status, stdoutSha256: sha256(result.stdout), stderrSha256: sha256(result.stderr) },
		stdout: String(result.stdout ?? ""),
		status: result.status,
	};
}

/**
 * 判定一个 run 的步骤证据。
 *
 * @param {{
 *   repo:string, runId:number|string, tag:string, tagCommitOid:string|null, tagObjectOid:string|null,
 *   run:object, jobs:object, commands:object[], collectedAt?:string, evidenceSource?:string,
 *   expected?:{pluginVersion?:string, carrierVersion?:string, build?:number|null},
 * }} input
 * @returns {object} bundle（含 verdict/reasons/digest）
 */
export function judgeRunEvidence({
	repo,
	runId,
	tag,
	tagCommitOid,
	tagObjectOid = null,
	run,
	jobs,
	commands = [],
	collectedAt = new Date().toISOString(),
	evidenceSource = "gh-api",
	expected = {},
} = {}) {
	const reasons = [];
	const fail = (code, detail) => {
		reasons.push({ code, detail: String(detail ?? "") });
	};

	// ── run 与 tag 的绑定 ──
	const headSha = typeof run?.head_sha === "string" ? run.head_sha : null;
	const headBranch = typeof run?.head_branch === "string" ? run.head_branch : null;
	const workflowPath = typeof run?.path === "string" ? run.path : null;
	if (headSha === null) fail("run-head-sha-missing", "run 缺少 head_sha");
	if (tagCommitOid === null || tagCommitOid === "") fail("tag-commit-missing", `无法解析 tag ${tag} 指向的提交`);
	if (headSha !== null && tagCommitOid !== null && headSha !== tagCommitOid) {
		fail("run-head-sha-mismatch", `run.head_sha=${headSha} tag.commit=${tagCommitOid}`);
	}
	if (headBranch !== null && tag !== "" && headBranch !== tag) {
		fail("run-head-branch-mismatch", `run.head_branch=${headBranch} tag=${tag}`);
	}
	if (workflowPath !== null && !workflowPath.endsWith(WORKFLOW_FILE)) {
		fail("run-workflow-mismatch", `run.path=${workflowPath}`);
	}
	// 坐标一致性（调用方给了期望就必须满足；tag 的 plugin/carrier/build 由 intents 决定）。
	if (expected.build !== undefined && expected.build !== null && Number(expected.build) <= 0) {
		fail("expected-build-invalid", JSON.stringify(expected.build));
	}

	// ── job 与步骤的唯一定位 ──
	const jobList = Array.isArray(jobs?.jobs) ? jobs.jobs : (Array.isArray(jobs) ? jobs : []);
	const namedJobs = jobList.filter((job) => job?.name === JOB_NAME);
	if (jobList.length === 0) fail("run-jobs-missing", "jobs 视图为空");
	else if (namedJobs.length !== 1) fail("run-job-ambiguous", `名为 ${JOB_NAME} 的 job 数量=${namedJobs.length}`);
	const steps = namedJobs.length === 1 && Array.isArray(namedJobs[0]?.steps) ? namedJobs[0].steps : null;
	if (steps === null && namedJobs.length === 1) fail("run-steps-missing", "job 没有 steps");

	const pick = (name) => {
		if (steps === null) return { step: null, state: "unknown" };
		const matches = steps.filter((step) => step?.name === name);
		if (matches.length === 0) return { step: null, state: "absent" };
		if (matches.length > 1) {
			fail("step-ambiguous", `步骤「${name}」出现 ${matches.length} 次，无法唯一定位`);
			return { step: null, state: "ambiguous" };
		}
		return { step: matches[0], state: "found" };
	};
	const carrier = pick(CARRIER_STEP_NAME);
	const plugin = pick(PLUGIN_STEP_NAME);
	// 「插件步骤不存在」不能当「从未开始」：那是「workflow 版本里没有该步骤/步骤被改名」，
	// 与「步骤存在但从未执行」是两件事；后者（started_at 为空）才是可判定的未发证据。
	if (plugin.state === "absent") fail("plugin-step-missing", `run 的步骤里没有「${PLUGIN_STEP_NAME}」`);
	const summarizeStep = (picked, name) => ({
		name,
		state: picked.state,
		startedAt: typeof picked.step?.started_at === "string" ? picked.step.started_at : null,
		completedAt: typeof picked.step?.completed_at === "string" ? picked.step.completed_at : null,
		conclusion: typeof picked.step?.conclusion === "string" ? picked.step.conclusion : null,
		rawSha256: picked.step ? sha256(canonicalJson(picked.step)) : null,
	});
	const carrierStep = summarizeStep(carrier, CARRIER_STEP_NAME);
	const pluginStep = summarizeStep(plugin, PLUGIN_STEP_NAME);

	// ── verdict ──
	let verdict = VERDICTS.INDETERMINATE;
	const pluginStarted = pluginStep.startedAt !== null && pluginStep.startedAt !== "";
	if (pluginStarted) {
		verdict = VERDICTS.MAYBE_DISPATCHED;
	} else if (pluginStep.state === "found" || pluginStep.state === "absent") {
		// 「步骤从未开始」：不存在，或存在但无 startedAt（skipped/未执行）。
		const skippedWithoutStart = pluginStep.startedAt === null
			&& (pluginStep.conclusion === "skipped" || pluginStep.conclusion === null);
		if (skippedWithoutStart) {
			verdict = reasons.length === 0 ? VERDICTS.NOT_DISPATCHED : VERDICTS.INDETERMINATE;
		} else {
			fail("plugin-step-unresolved", `插件步骤无 startedAt 但 conclusion=${JSON.stringify(pluginStep.conclusion)}`);
		}
	}
	// 任何已记录的阻断（run/tag 绑定失败、job/步骤歧义、gh 失败）都压回 indeterminate。
	if (reasons.length > 0) verdict = VERDICTS.INDETERMINATE;

	const bundle = {
		schema: RUN_EVIDENCE_SCHEMA,
		kind: RUN_EVIDENCE_KIND,
		repo: String(repo ?? ""),
		runId: Number.isSafeInteger(Number(runId)) ? Number(runId) : String(runId ?? ""),
		runAttempt: Number.isSafeInteger(Number(run?.run_attempt)) ? Number(run.run_attempt) : null,
		tag: String(tag ?? ""),
		tagObjectOid: tagObjectOid ?? null,
		tagCommitOid: tagCommitOid ?? null,
		headSha,
		headBranch,
		workflowPath,
		event: typeof run?.event === "string" ? run.event : null,
		conclusion: typeof run?.conclusion === "string" ? run.conclusion : null,
		carrierStep,
		pluginStep,
		expected: {
			pluginVersion: expected.pluginVersion ?? null,
			carrierVersion: expected.carrierVersion ?? null,
			build: expected.build ?? null,
		},
		evidenceSource,
		collectedAt,
		commands,
		reasons,
		verdict,
	};
	bundle.digest = evidenceDigest(bundle);
	return bundle;
}

/**
 * 离线复盘/测试：从一个 fixture 构建 bundle。
 * fixture 形状：{ repo, runId, tag, tagObjectOid?, tagCommitOid?, run, jobs, expected? }
 * 其中的 `run`/`jobs` 就是 GitHub API 的响应体，测试可原样复现 v3.4.1 的 run 形状。
 */
export function buildEvidenceFromFixture(fixture = {}) {
	if (fixture === null || typeof fixture !== "object" || Array.isArray(fixture)) {
		throw new Error("fixture 必须是对象");
	}
	const bundle = judgeRunEvidence({
		repo: fixture.repo,
		runId: fixture.runId,
		tag: fixture.tag,
		tagObjectOid: fixture.tagObjectOid ?? null,
		tagCommitOid: fixture.tagCommitOid ?? null,
		run: fixture.run ?? {},
		jobs: fixture.jobs ?? { jobs: [] },
		commands: [{ program: "fixture", args: ["--from-json"], exitCode: 0, stdoutSha256: sha256(canonicalJson(fixture)), stderrSha256: sha256("") }],
		collectedAt: fixture.collectedAt ?? new Date().toISOString(),
		evidenceSource: "fixture",
		expected: fixture.expected ?? {},
	});
	return bundle;
}

/**
 * 只读采集（gh api GET）。gh 非零退出不会抛出：落到 indeterminate + 退出码证据。
 * @param {{repo:string, runId:number|string, tag:string, runner?:Function, collectedAt?:string, expected?:object}} input
 */
export function collectRunEvidence({ repo, runId, tag, runner = defaultRunner, collectedAt, expected = {} } = {}) {
	const commands = [];
	const call = (endpoint) => {
		const result = apiGet(runner, { repo, endpoint });
		commands.push(result.command);
		if (result.status !== 0) return { ok: false, text: "" };
		return { ok: true, text: result.stdout };
	};
	const runView = call(`repos/${repo}/actions/runs/${runId}`);
	let run = {};
	try {
		run = runView.ok ? JSON.parse(runView.text) : {};
	} catch {
		run = {};
	}
	const jobsView = call(`repos/${repo}/actions/runs/${runId}/jobs`);
	let jobs = { jobs: [] };
	try {
		jobs = jobsView.ok ? JSON.parse(jobsView.text) : { jobs: [] };
	} catch {
		jobs = { jobs: [] };
	}
	// tag → commit：轻量 tag 直接是 commit；annotated tag 需再解一层。
	const tagRefView = call(`repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`);
	let tagObjectOid = null;
	let tagCommitOid = null;
	try {
		const ref = tagRefView.ok ? JSON.parse(tagRefView.text) : null;
		tagObjectOid = typeof ref?.object?.sha === "string" ? ref.object.sha : null;
		if (ref?.object?.type === "commit") tagCommitOid = tagObjectOid;
	} catch {
		tagObjectOid = null;
	}
	if (tagObjectOid !== null && tagCommitOid === null) {
		const tagView = call(`repos/${repo}/git/tags/${tagObjectOid}`);
		try {
			const tagObject = tagView.ok ? JSON.parse(tagView.text) : null;
			tagCommitOid = typeof tagObject?.object?.sha === "string" ? tagObject.object.sha : null;
		} catch {
			tagCommitOid = null;
		}
	}
	const bundle = judgeRunEvidence({
		repo,
		runId,
		tag,
		tagObjectOid,
		tagCommitOid,
		run,
		jobs,
		commands,
		collectedAt: collectedAt ?? new Date().toISOString(),
		evidenceSource: "gh-api",
		expected,
	});
	if (!runView.ok || !jobsView.ok || !tagRefView.ok) {
		bundle.reasons.push({
			code: "gh-command-failed",
			detail: `exitCodes=${commands.map((command) => command.exitCode).join(",")}`,
		});
		bundle.verdict = VERDICTS.INDETERMINATE;
		bundle.digest = evidenceDigest(bundle);
	}
	return bundle;
}

function defaultRunner(program, args) {
	return spawnSync(program, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

/**
 * 读取并校验证据 bundle（消费方入口）。**不信任文件内容**：重算 digest、校验形状。
 * @param {string} file
 * @returns {{ok:boolean, bundle:object|null, reasons:object[], digest:string|null}}
 */
export function readEvidenceBundle(file) {
	const reasons = [];
	let bundle;
	try {
		bundle = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		return { ok: false, bundle: null, reasons: [{ code: "evidence-unreadable", detail: String(error?.message ?? error) }], digest: null };
	}
	if (bundle === null || typeof bundle !== "object" || Array.isArray(bundle)) {
		return { ok: false, bundle: null, reasons: [{ code: "evidence-invalid", detail: "bundle 必须是对象" }], digest: null };
	}
	if (bundle.schema !== RUN_EVIDENCE_SCHEMA) reasons.push({ code: "evidence-schema-unsupported", detail: `schema=${JSON.stringify(bundle.schema)}` });
	if (bundle.kind !== RUN_EVIDENCE_KIND) reasons.push({ code: "evidence-kind-unsupported", detail: JSON.stringify(bundle.kind) });
	const digest = evidenceDigest(bundle);
	if (typeof bundle.digest !== "string" || bundle.digest !== digest) {
		reasons.push({ code: "evidence-digest-mismatch", detail: `expect=${digest} actual=${JSON.stringify(bundle.digest)}` });
	}
	if (!Object.values(VERDICTS).includes(bundle.verdict)) reasons.push({ code: "evidence-verdict-invalid", detail: JSON.stringify(bundle.verdict) });
	if (!isRfc3339Utc(bundle.collectedAt)) reasons.push({ code: "evidence-collected-at-invalid", detail: JSON.stringify(bundle.collectedAt) });
	if (!Number.isSafeInteger(bundle.runId) || bundle.runId <= 0) reasons.push({ code: "evidence-run-id-invalid", detail: JSON.stringify(bundle.runId) });
	if (typeof bundle.repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(bundle.repo)) reasons.push({ code: "evidence-repo-invalid", detail: JSON.stringify(bundle.repo) });
	if (typeof bundle.tag !== "string" || bundle.tag === "") reasons.push({ code: "evidence-tag-invalid", detail: JSON.stringify(bundle.tag) });
	if (typeof bundle.headSha !== "string" || bundle.headSha === "") reasons.push({ code: "evidence-head-sha-missing", detail: "" });
	if (typeof bundle.tagCommitOid !== "string" || bundle.tagCommitOid === "") reasons.push({ code: "evidence-tag-commit-missing", detail: "" });
	else if (bundle.headSha !== bundle.tagCommitOid) reasons.push({ code: "evidence-tag-commit-mismatch", detail: `head=${bundle.headSha} tag=${bundle.tagCommitOid}` });
	if (!Array.isArray(bundle.commands) || bundle.commands.length === 0) reasons.push({ code: "evidence-commands-missing", detail: "" });
	return { ok: reasons.length === 0, bundle, reasons, digest };
}

/** 供 release-gate 使用的紧凑摘要（写进 release-meta 的 recovery 记录）。 */
export function evidenceSummary(bundle) {
	return {
		bundleDigest: bundle.digest,
		runId: bundle.runId,
		runAttempt: bundle.runAttempt,
		repo: bundle.repo,
		tag: bundle.tag,
		verdict: bundle.verdict,
		collectedAt: bundle.collectedAt,
		headSha: bundle.headSha,
		tagCommitOid: bundle.tagCommitOid,
		evidenceSource: bundle.evidenceSource,
		pluginStepStartedAt: bundle.pluginStep?.startedAt ?? null,
		pluginStepConclusion: bundle.pluginStep?.conclusion ?? null,
	};
}

function writeBundle(file, bundle) {
	if (file) fs.writeFileSync(file, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
}

function parseArgs(argv) {
	const options = { command: argv[0] ?? "", repo: null, runId: null, tag: null, file: null, out: null, json: false };
	for (let index = 1; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--repo") options.repo = argv[++index];
		else if (arg === "--run-id") options.runId = Number.parseInt(argv[++index], 10);
		else if (arg === "--tag") options.tag = argv[++index];
		else if (arg === "--file") options.file = path.resolve(argv[++index]);
		else if (arg === "--out") options.out = path.resolve(argv[++index]);
		else if (arg === "--json") options.json = true;
		else if (arg === "--help" || arg === "-h") options.help = true;
		else throw new Error(`未知参数: ${arg}`);
	}
	return options;
}

function main(argv) {
	let options;
	try {
		options = parseArgs(argv);
	} catch (error) {
		process.stderr.write(`证据采集参数错误：${String(error?.message ?? error)}\n`);
		return 1;
	}
	if (options.help || options.command === "") {
		process.stdout.write("用法: collect --repo OWNER/REPO --run-id N --tag vX.Y.Z [--out FILE] | from-json --file F [--out FILE] | verify --file BUNDLE [--json]\n");
		return options.command === "" ? 1 : 0;
	}
	if (options.command === "collect") {
		if (!options.repo || !options.tag || !Number.isSafeInteger(options.runId)) {
			process.stderr.write("collect 需要 --repo/--run-id/--tag\n");
			return 1;
		}
		const bundle = collectRunEvidence({ repo: options.repo, runId: options.runId, tag: options.tag });
		writeBundle(options.out, bundle);
		process.stdout.write(`${JSON.stringify(options.json ? bundle : evidenceSummary(bundle), null, 2)}\n`);
		// 采集成功（哪怕 verdict=indeterminate）不是错误：bundle 记录事实，由消费方拒绝。
		return 0;
	}
	if (options.command === "from-json") {
		if (!options.file) {
			process.stderr.write("from-json 需要 --file\n");
			return 1;
		}
		const fixture = JSON.parse(fs.readFileSync(options.file, "utf8"));
		const bundle = buildEvidenceFromFixture(fixture);
		writeBundle(options.out, bundle);
		process.stdout.write(`${JSON.stringify(options.json ? bundle : evidenceSummary(bundle), null, 2)}\n`);
		return 0;
	}
	if (options.command === "verify") {
		if (!options.file) {
			process.stderr.write("verify 需要 --file\n");
			return 1;
		}
		const result = readEvidenceBundle(options.file);
		process.stdout.write(`${JSON.stringify(options.json ? result : { ok: result.ok, verdict: result.bundle?.verdict ?? null, digest: result.digest, reasons: result.reasons }, null, 2)}\n`);
		if (!result.ok) return 1;
		return result.bundle.verdict === VERDICTS.NOT_DISPATCHED ? 0 : 2;
	}
	process.stderr.write(`未知子命令: ${options.command}\n`);
	return 1;
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) : false;
if (invoked) process.exitCode = main(process.argv.slice(2));
