// #237：release-meta helper 的 unknown 标记失败不得静默。
//
// 缺陷：#221 引入的超时分支以 `release_meta_mark unknown "..." || true` /
// `release_meta_mark_unknown "..." || true` 调用 helper；helper 内部在 `||` 条件上下文里
// `set -e` 失效，且 git/node 步骤未显式检查失败，导致 mark-intent/checkout/push 失败被吞掉，
// job 仍只按原超时退出，intent 未标记 unknown 也无明确错误。
//
// 本测试从真实 workflow 抽取两套 helper 源码与真实超时调用分支，在隔离临时目录用假
// release-gate.mjs / 假 git 执行（不访问网络、不发布、不写真实 release-meta）。
// 另按 #237/#239 核对：recovery job 是 `path: tools` 检出，仓库的 tools/release/release-gate.mjs
// 在 runner 上即 `$GITHUB_WORKSPACE/tools/tools/release/release-gate.mjs`（见 recovery-layout-contract 测试）
// ——不要按 issue 原始误报改回单层 `tools/` 布局路径。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parseWorkflowFile, workflowSteps } from "./helpers/workflow-yaml.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKFLOW_FILE = path.join(ROOT, ".github", "workflows", "publish-npm.yml");
const WORKFLOW_TEXT = fs.readFileSync(WORKFLOW_FILE, "utf8");
const WORKFLOW = parseWorkflowFile(WORKFLOW_FILE);

function runOf(jobId, stepName) {
	const step = workflowSteps(WORKFLOW, jobId).find((candidate) => candidate.name === stepName);
	assert.ok(step && typeof step.run === "string", `workflow 缺少 ${jobId}/${stepName}`);
	return step.run;
}

function stepOf(jobId, stepName) {
	const step = workflowSteps(WORKFLOW, jobId).find((candidate) => candidate.name === stepName);
	assert.ok(step, `workflow 缺少 ${jobId}/${stepName}`);
	return step;
}

function helperText(stepRun, filename) {
	const match = stepRun.match(new RegExp(`cat > "\\$RUNNER_TEMP/${filename}" <<'SH'\\n([\\s\\S]*?)\\nSH\\n`));
	assert.ok(match, `无法从真实 workflow 抽取 ${filename} heredoc`);
	return match[1];
}

const PUBLISH_HELPER = helperText(runOf("publish", "Write release-meta helper functions"), "release-meta-helpers\\.sh");
const RECOVERY_HELPER = helperText(
	runOf("recovery", "Prepare release-meta helpers (always read the latest authority)"),
	"recovery-meta-helpers\\.sh",
);

/** 抽取真实超时分支（`if ! <fn> ...; then ... fi` 直至随后的 `exit 1`）。 */
function timeoutBranch(stepRun, fnName) {
	const lines = stepRun.split("\n");
	const start = lines.findIndex((line) => line.trimStart().startsWith(`if ! ${fnName}`));
	assert.ok(start >= 0, `缺少 ${fnName} 超时分支`);
	let end = start;
	while (end < lines.length && lines[end].trim() !== "exit 1") end += 1;
	assert.ok(end < lines.length, `${fnName} 超时分支缺少原退出`);
	return lines.slice(start, end + 1).join("\n");
}

const BRANCHES = [
	{
		name: "publish/carrier",
		jobId: "publish",
		stepName: "Publish carrier",
		helper: PUBLISH_HELPER,
		helperFile: "release-meta-helpers.sh",
		layout: "publish",
		fnName: "release_meta_mark",
		note: "carrier visibility timeout (read-only wait exhausted)",
		label: "carrier",
	},
	{
		name: "publish/plugin",
		jobId: "publish",
		stepName: "Publish plugin",
		helper: PUBLISH_HELPER,
		helperFile: "release-meta-helpers.sh",
		layout: "publish",
		fnName: "release_meta_mark",
		note: "plugin visibility timeout (read-only wait exhausted)",
		label: "plugin",
	},
	{
		name: "recovery/resume-plugin",
		jobId: "recovery",
		stepName: "Publish original plugin bytes (staging only, exactly once)",
		helper: RECOVERY_HELPER,
		helperFile: "recovery-meta-helpers.sh",
		layout: "recovery",
		fnName: "release_meta_mark_unknown",
		note: "resume plugin visibility timeout (read-only wait exhausted)",
		label: "resume plugin",
	},
].map((branch) => ({
	...branch,
	stepRun: runOf(branch.jobId, branch.stepName),
	timeout: timeoutBranch(runOf(branch.jobId, branch.stepName), branch.fnName),
}));

const FAKE_GIT = `#!/usr/bin/env bash
set -u
args="$*"
case " $args " in
  *" push "*) echo "git push" >> "$CALL_LOG"; if [[ "\${FAIL_STAGE:-}" == "push" ]]; then echo "fixture push failure" >&2; exit 1; fi; exit 0 ;;
  *" status "*) echo "git status" >> "$CALL_LOG"; if [[ "\${FAIL_STAGE:-}" == "push-status" ]]; then exit 1; fi; if [[ "\${NO_CHANGES:-}" == "1" ]]; then exit 0; fi; printf ' M build-policy.json\\n'; exit 0 ;;
  *" worktree add "*) echo "git worktree add" >> "$CALL_LOG"; if [[ "\${FAIL_STAGE:-}" == "checkout" ]]; then echo "fixture worktree failure" >&2; exit 1; fi; exit 0 ;;
  *" fetch "*) echo "git fetch" >> "$CALL_LOG"; if [[ "\${FAIL_STAGE:-}" == "checkout" ]]; then exit 1; fi; exit 0 ;;
  *" reset "*) echo "git reset" >> "$CALL_LOG"; if [[ "\${FAIL_STAGE:-}" == "checkout" ]]; then exit 1; fi; exit 0 ;;
  *" config "*) echo "git config" >> "$CALL_LOG"; exit 0 ;;
  *" add "*) echo "git add" >> "$CALL_LOG"; exit 0 ;;
  *" commit "*) echo "git commit" >> "$CALL_LOG"; exit 0 ;;
esac
echo "git other" >> "$CALL_LOG"
exit 0
`;

const FAKE_RELEASE_GATE = `import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALL_LOG, "release-gate " + args.join(" ") + "\\n");
if (args[0] === "mark-intent" && process.env.FAIL_MARK === "1") {
  console.error("::error::fixture-mark-intent-failed: fixture");
  process.exit(1);
}
process.exit(0);
`;

/**
 * 在隔离目录执行真实 helper + 真实超时分支。
 * 不提供真实 token/网络；git 与 release-gate 均为临时 stub。
 */
function runScenario(branch, options = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-unknown-mark-"));
	try {
		const binDir = path.join(dir, "bin");
		const runnerTemp = path.join(dir, "runner");
		const workspace = path.join(dir, "workspace");
		const callLog = path.join(dir, "calls.log");
		fs.mkdirSync(binDir, { recursive: true });
		fs.mkdirSync(runnerTemp, { recursive: true });
		fs.mkdirSync(path.join(workspace, "tools"), { recursive: true });
		const gitPath = path.join(binDir, "git");
		fs.writeFileSync(gitPath, FAKE_GIT, { mode: 0o755 });

		const helperFile = path.join(runnerTemp, branch.helperFile);
		fs.writeFileSync(helperFile, branch.helper, "utf8");
		const worktree = path.join(runnerTemp, "release-meta-wt");
		fs.mkdirSync(worktree, { recursive: true });
		if (options.hasWorktree !== false) fs.mkdirSync(path.join(worktree, ".git"), { recursive: true });

		if (options.missingTool !== true) {
			const toolDir = branch.layout === "publish"
				? path.join(workspace, "tools", "release")
				: path.join(workspace, "tools", "tools", "release");
			fs.mkdirSync(toolDir, { recursive: true });
			fs.writeFileSync(path.join(toolDir, "release-gate.mjs"), FAKE_RELEASE_GATE, "utf8");
		}

		const script = `set -euo pipefail
source "$HELPER_FILE"
${branch.timeout}
`;
		const env = {
			PATH: `${binDir}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
			HOME: dir,
			TMPDIR: dir,
			RUNNER_TEMP: runnerTemp,
			GITHUB_WORKSPACE: workspace,
			GITHUB_REPOSITORY: "fixture/dsh-mobile-remote",
			TAG: "v3.4.3",
			RELEASE_META_TOKEN: "fixture-secret-token",
			CALL_LOG: callLog,
			HELPER_FILE: helperFile,
			...(options.env ?? {}),
		};
		if (options.omitToken) delete env.RELEASE_META_TOKEN;
		const result = spawnSync("bash", ["-c", script], { cwd: dir, env, encoding: "utf8" });
		const calls = fs.existsSync(callLog)
			? fs.readFileSync(callLog, "utf8").trim().split("\n").filter(Boolean)
			: [];
		return {
			status: result.status,
			stdout: result.stdout ?? "",
			stderr: result.stderr ?? "",
			output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
			calls,
			workspace,
			runnerTemp,
			helperFile,
		};
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

function assertOrder(calls, patterns) {
	let last = -1;
	for (const pattern of patterns) {
		const index = calls.findIndex((line) => line.includes(pattern));
		assert.ok(index >= 0, `调用日志缺少 ${pattern}：${JSON.stringify(calls)}`);
		assert.ok(index > last, `${pattern} 顺序错误：${JSON.stringify(calls)}`);
		last = index;
	}
}

test("workflow: #237 unknown 标记失败不静默 — 静态断言（无 || true、显式错误/退出、path:tools 布局正确）", () => {
	// 三处超时调用不再以 || true 吞错；原 visibility-unknown 阻断仍保留，并各自以 exit 1 结束。
	assert.doesNotMatch(WORKFLOW_TEXT, /release_meta_mark(?:_unknown)?[^\n]*\|\|\s*true/);
	assert.equal((WORKFLOW_TEXT.match(/if ! release_meta_mark unknown "/g) ?? []).length, 2, "publish carrier/plugin 两处");
	assert.equal((WORKFLOW_TEXT.match(/if ! release_meta_mark_unknown "/g) ?? []).length, 1, "recovery resume 一处");
	assert.equal((WORKFLOW_TEXT.match(/::error::release-unknown-mark-failed:/g) ?? []).length, 3);
	for (const branch of BRANCHES) {
		assert.doesNotMatch(branch.timeout, /\|\|\s*true/, `${branch.name} 不得吞错`);
		assert.match(branch.timeout, /::error::release-unknown-mark-failed:/);
		assert.match(branch.timeout, /stage=\$\{RELEASE_META_FAILURE_STAGE:-unknown\}/);
		assert.match(branch.timeout, /\n\s*exit 1$/);
		// 原超时阻断/提示保留。
		assert.match(branch.stepRun, /release-visibility-unknown/);
		assert.match(branch.timeout, new RegExp(branch.note.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	}
	// 职责边界：原 wait-visible 失败仍阻断（exit 1）；helper 失败返回 1 由调用点显式报错，不伪装成功。
	assert.match(BRANCHES[0].stepRun, /if ! node tools\/release\/release-gate\.mjs wait-visible/);
	assert.match(BRANCHES[1].stepRun, /if ! node tools\/release\/release-gate\.mjs wait-visible/);
	assert.match(BRANCHES[2].stepRun, /if ! node tools\/release\/release-gate\.mjs wait-visible/);
	// recovery 超时步骤需要可写 token 才能把 unknown 推回 release-meta（与其他写步骤一致）。
	const recoveryPublishStep = stepOf("recovery", "Publish original plugin bytes (staging only, exactly once)");
	assert.match(String(recoveryPublishStep.env?.RELEASE_META_TOKEN ?? ""), /secrets\.RELEASE_META_TOKEN \|\| github\.token/);

	// helper 内部必须显式传播 checkout/mark-intent/push 失败（不能依赖被 || 屏蔽的 set -e）。
	for (const helper of [PUBLISH_HELPER, RECOVERY_HELPER]) {
		assert.doesNotMatch(helper, /\bexit 1\b/, "helper 失败应 return 1 供调用点报错，不能吞/提前 exit");
		assert.match(helper, /RELEASE_META_FAILURE_STAGE="checkout"/);
		assert.match(helper, /RELEASE_META_FAILURE_STAGE="mark-intent"/);
		assert.match(helper, /RELEASE_META_FAILURE_STAGE="push"/);
		assert.match(helper, /release-meta-checkout-failed/);
		assert.match(helper, /release-meta-mark-intent-failed/);
		assert.match(helper, /release-meta-cas-conflict/);
		assert.match(helper, /if ! node .* mark-intent \\/);
		assert.match(helper, /if ! git .*push "https:\/\/x-access-token:\$\{RELEASE_META_TOKEN\}@/);
	}
	assert.match(PUBLISH_HELPER, /node "\$GITHUB_WORKSPACE\/tools\/release\/release-gate\.mjs" mark-intent/);
	assert.match(PUBLISH_HELPER, /RELEASE_META_FAILURE_STAGE=""/);
	assert.match(RECOVERY_HELPER, /if ! node "\$GITHUB_WORKSPACE\/tools\/tools\/release\/release-gate\.mjs" mark-intent/);
	assert.match(RECOVERY_HELPER, /if ! git -C "\$RELEASE_META_WT" fetch origin/);
	assert.match(RECOVERY_HELPER, /if ! git -C "\$RELEASE_META_WT" reset --hard/);
	assert.doesNotMatch(RECOVERY_HELPER, /^\s*cd\s+/m, "sourced helper 不得 cd 污染 converge 循环");

	// #237/#239 路径核对：publish job 检出到 workspace 根，recovery job 检出到 workspace/tools；
	// 两个 helper 各自解析到真实存在文件（recovery 的 tools/tools/release 是 path:tools 布局的正确路径）。
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-layout-paths-"));
	try {
		const recoveryWorkspace = path.join(dir, "recovery-ws");
		const publishWorkspace = path.join(dir, "publish-ws");
		fs.cpSync(path.join(ROOT, "tools"), path.join(recoveryWorkspace, "tools", "tools"), { recursive: true });
		fs.cpSync(path.join(ROOT, "tools"), path.join(publishWorkspace, "tools"), { recursive: true });
		const recoveryTarget = path.join(recoveryWorkspace, "tools", "tools", "release", "release-gate.mjs");
		const publishTarget = path.join(publishWorkspace, "tools", "release", "release-gate.mjs");
		assert.ok(fs.existsSync(recoveryTarget), "recovery helper 路径必须解析到真实工具");
		assert.ok(fs.existsSync(publishTarget), "publish helper 路径必须解析到真实工具");
		assert.equal(fs.existsSync(path.join(recoveryWorkspace, "tools", "tools", "release-gate.mjs")), false);
		assert.equal(fs.existsSync(path.join(recoveryWorkspace, "tools", "release-gate.mjs")), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

for (const branch of BRANCHES) {
	test(`workflow: #237 ${branch.name} 超时 — unknown 标记成功/推送顺序与 job 仍失败`, () => {
		const result = runScenario(branch);
		assert.equal(result.status, 1, "可见性超时仍必须使 job 失败退出");
		assert.doesNotMatch(result.output, /release-unknown-mark-failed/, "mark 成功时不应报标记失败");
		assert.doesNotMatch(result.output, /fixture-secret-token/, "输出不得回显 token");
		const mark = result.calls.find((line) => line.startsWith("release-gate mark-intent "));
		assert.ok(mark, `未调用 mark-intent：${JSON.stringify(result.calls)}`);
		assert.match(mark, /--status unknown/);
		assert.match(mark, new RegExp(`--note ${branch.note.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
		assert.match(mark, /--tag v3\.4\.3/);
		assert.match(mark, /--policy .*\/release-meta-wt\/build-policy\.json/);
		if (branch.layout === "publish") {
			assertOrder(result.calls, ["release-gate mark-intent", "git status", "git config", "git add", "git commit", "git push"]);
		} else {
			assertOrder(result.calls, ["git fetch", "git reset", "release-gate mark-intent", "git status", "git config", "git add", "git commit", "git push"]);
		}
	});

	test(`workflow: #237 ${branch.name} 超时 — mark-intent 失败显式报错、不 push、job 失败`, () => {
		const result = runScenario(branch, { env: { FAIL_MARK: "1" } });
		assert.equal(result.status, 1);
		assert.match(result.output, /::error::release-unknown-mark-failed: stage=mark-intent/);
		assert.match(result.output, /::error::release-meta-mark-intent-failed/);
		assert.match(result.output, /意图保持原状态\/可能为 submitted/);
		assert.match(result.output, /禁止重发\/删 tag/);
		assert.match(result.output, /fixture-mark-intent-failed/);
		assert.ok(result.calls.some((line) => line.startsWith("release-gate mark-intent ")));
		assert.equal(result.calls.some((line) => line === "git push" || line.startsWith("git push ")), false, "mark 失败不得继续 push");
		assert.equal(result.calls.includes("git commit"), false, "mark 失败不得继续 commit");
		assert.equal(result.calls.includes("git add"), false, "mark 失败不得继续 add");
		assert.doesNotMatch(result.output, /fixture-secret-token/);
	});

	test(`workflow: #237 ${branch.name} 超时 — checkout 失败显式报错、不 mark、不 push`, () => {
		const result = runScenario(branch, { hasWorktree: false, env: { FAIL_STAGE: "checkout" } });
		assert.equal(result.status, 1);
		assert.match(result.output, /::error::release-unknown-mark-failed: stage=checkout/);
		assert.match(result.output, /::error::release-meta-checkout-failed/);
		assert.ok(result.calls.includes("git worktree add"));
		assert.equal(result.calls.some((line) => line.startsWith("release-gate ")), false, "checkout 失败不得调用 mark-intent");
		assert.equal(result.calls.some((line) => line === "git push" || line.startsWith("git push ")), false);
		assert.doesNotMatch(result.output, /fixture-secret-token/);
		if (branch.layout === "recovery") {
			// 已存在 worktree 时，权威 fetch 失败同样不得用旧快照继续 mark/push。
			const fetchFailed = runScenario(branch, { env: { FAIL_STAGE: "checkout" } });
			assert.equal(fetchFailed.status, 1);
			assert.match(fetchFailed.output, /::error::release-unknown-mark-failed: stage=checkout/);
			assert.match(fetchFailed.output, /release-meta-checkout-failed: 同步权威 release-meta 失败/);
			assert.ok(fetchFailed.calls.includes("git fetch"));
			assert.equal(fetchFailed.calls.includes("git reset"), false);
			assert.equal(fetchFailed.calls.some((line) => line.startsWith("release-gate ")), false);
			assert.equal(fetchFailed.calls.includes("git push"), false);
		}
	});

	test(`workflow: #237 ${branch.name} 超时 — push/CAS 失败显式报错，不静默成功`, () => {
		const result = runScenario(branch, { env: { FAIL_STAGE: "push" } });
		assert.equal(result.status, 1);
		assert.match(result.output, /::error::release-unknown-mark-failed: stage=push/);
		assert.match(result.output, /::error::release-meta-cas-conflict/);
		assert.ok(result.calls.some((line) => line.startsWith("release-gate mark-intent ")));
		assert.ok(result.calls.some((line) => line === "git push" || line.startsWith("git push ")));
		assert.doesNotMatch(result.output, /fixture-secret-token/);
	});

	test(`workflow: #237 ${branch.name} 超时 — token 缺失/路径缺失均显式失败、不静默`, () => {
		const noToken = runScenario(branch, { omitToken: true });
		assert.equal(noToken.status, 1);
		assert.match(noToken.output, /::error::release-unknown-mark-failed: stage=token/);
		assert.match(noToken.output, /::error::release-meta-write-token-missing/);
		assert.equal(noToken.calls.some((line) => line.startsWith("release-gate ")), false, "token 缺失不得调用 mark-intent");
		assert.equal(noToken.calls.some((line) => line === "git push" || line.startsWith("git push ")), false);

		const missingTool = runScenario(branch, { missingTool: true });
		assert.equal(missingTool.status, 1);
		assert.match(missingTool.output, /::error::release-unknown-mark-failed: stage=mark-intent/);
		assert.match(missingTool.output, /::error::release-meta-mark-intent-failed/);
		assert.match(missingTool.output, /Cannot find module|ERR_MODULE_NOT_FOUND/);
		assert.equal(missingTool.calls.some((line) => line.startsWith("release-gate ")), false, "工具缺失时 node 未加载到 stub，不得假装 mark 成功");
		assert.equal(missingTool.calls.some((line) => line === "git push" || line.startsWith("git push ")), false);
	});
}

test("workflow: #237 unknown 标记 — policy 无变化时不 commit/push，但仍保留原超时失败", () => {
	for (const branch of [BRANCHES[0], BRANCHES[2]]) {
		const result = runScenario(branch, { env: { NO_CHANGES: "1" } });
		assert.equal(result.status, 1);
		assert.match(result.output, /release-meta unchanged \(intent-unknown\); no commit/);
		assert.doesNotMatch(result.output, /release-unknown-mark-failed/);
		assert.ok(result.calls.some((line) => line.startsWith("release-gate mark-intent ")));
		assert.equal(result.calls.includes("git commit"), false);
		assert.equal(result.calls.includes("git push"), false);
	}
});
