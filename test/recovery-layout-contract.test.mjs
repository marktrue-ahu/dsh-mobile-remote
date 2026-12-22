// #229：publish-npm.yml recovery job 的**运行时布局契约**。
//
// recovery job 用 `actions/checkout` 的 `path: tools` 把**整个仓库根**检出到
// `workspace/tools`，再用 19 处 `working-directory: tools` 让工具步骤以该检出根为 cwd。
// 因此所有工具路径都必须相对这个「仓库根」书写（PR-2 后为 `tools/release/release-gate.mjs`），而
// `require('../release/package.json')`、`--root ../release`、`--root .` 依赖的
// `workspace/release` / `workspace/tools` 语义保持不变。
//
// 本测试不联网、不依赖 /tmp 调查脚本：用本地最小目录复制出同样的布局，抽取每个
// run 块的 node/import/require 目标并断言可解析；负例把新写法改回旧写法，必须被抓住。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parseWorkflow, workflowSteps } from "./helpers/workflow-yaml.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKFLOW_FILE = path.join(ROOT, ".github", "workflows", "publish-npm.yml");
const WORKFLOW_TEXT = fs.readFileSync(WORKFLOW_FILE, "utf8");

/** 去掉 shell 注释，避免注释里的示例命令被当成真实调用。 */
function withoutComments(run) {
	return run
		.split("\n")
		.map((line) => line.replace(/(^|\s)#.*$/, ""))
		.join("\n");
}

/** 抽取一个 run 块里的 node 脚本/模块目标、import 目标与 require 目标。 */
function moduleTargets(run) {
	const code = withoutComments(run);
	const targets = [];
	for (const match of code.matchAll(/\bnode\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&()]+))/g)) {
		const target = match[1] ?? match[2] ?? match[3];
		if (!target || target.startsWith("-")) continue;
		targets.push({ kind: "node", target });
	}
	for (const match of code.matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
		if (isLocalSpecifier(match[1])) targets.push({ kind: "import", target: match[1] });
	}
	for (const match of code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) {
		if (isLocalSpecifier(match[1])) targets.push({ kind: "import", target: match[1] });
	}
	for (const match of code.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) {
		if (isLocalSpecifier(match[1])) targets.push({ kind: "require", target: match[1] });
	}
	return targets;
}

function isLocalSpecifier(target) {
	return target.startsWith(".") || target.startsWith("$GITHUB_WORKSPACE/") || path.isAbsolute(target);
}

/** 把 workflow 里的目标路径按 recovery job 的真实 cwd 解析成模拟布局下的绝对路径。 */
function resolveTarget(target, cwd, workspace) {
	if (target.startsWith("$GITHUB_WORKSPACE/")) {
		return path.join(workspace, target.slice("$GITHUB_WORKSPACE/".length));
	}
	if (target.includes("$")) return null;
	if (path.isAbsolute(target)) return target;
	return path.resolve(cwd, target);
}

/**
 * 收集布局违规：只检查 recovery job 中 `working-directory: tools` 的 run 块。
 * 返回空数组表示所有目标都能在模拟布局中解析。
 */
function layoutViolations(document, workspace) {
	const steps = workflowSteps(document, "recovery");
	const toolsCheckout = steps.find(
		(step) => String(step.uses ?? "").startsWith("actions/checkout@") && step.with?.path === "tools",
	);
	const violations = [];
	if (!toolsCheckout) return ["recovery job 缺少 path: tools 的 actions/checkout"];
	const toolSteps = steps.filter(
		(step) => step["working-directory"] === "tools" && typeof step.run === "string",
	);
	const cwd = path.join(workspace, "tools");
	for (const step of toolSteps) {
		for (const { kind, target } of moduleTargets(step.run)) {
			const resolved = resolveTarget(target, cwd, workspace);
			if (resolved === null) continue;
			if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
				violations.push(`${step.name} [${kind}] ${target} -> ${resolved}`);
			}
		}
	}
	return violations;
}

/** 模拟 actions/checkout path: tools（整仓根）+ path: release（tag 数据根）。 */
function makeWorkspace(t) {
	const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-layout-"));
	t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
	fs.mkdirSync(path.join(workspace, "tools"), { recursive: true });
	fs.mkdirSync(path.join(workspace, "release"), { recursive: true });
	// 只复制布局断言需要的部分；不复制仓库根 lib/，否则旧写法 ./lib/... 会被误判为可解析。
	fs.cpSync(path.join(ROOT, "tools"), path.join(workspace, "tools", "tools"), { recursive: true });
	fs.copyFileSync(path.join(ROOT, "package.json"), path.join(workspace, "tools", "package.json"));
	fs.copyFileSync(path.join(ROOT, "package.json"), path.join(workspace, "release", "package.json"));
	return workspace;
}

/** 从 recovery job 的 heredoc 中取出真实被 source 的 helper 源码。 */
function recoveryHelperText(document = parseWorkflow(WORKFLOW_TEXT)) {
	const step = workflowSteps(document, "recovery").find(
		(candidate) => candidate.name === "Prepare release-meta helpers (always read the latest authority)",
	);
	assert.ok(step && typeof step.run === "string", "recovery job 缺少 release-meta helper 步骤");
	const match = step.run.match(/cat > "\$RUNNER_TEMP\/recovery-meta-helpers\.sh" <<'SH'\n([\s\S]*?)\nSH\n/);
	assert.ok(match, "无法从 recovery helper 步骤中抽取 heredoc 源码");
	return match[1];
}

/**
 * 在最小模拟布局里跑双臂 converge 核销循环：
 *   release_meta_checkout → node tools/release/release-gate.mjs record-verified → release_meta_push
 * 使用真实 helper 源码 + 假 git（status 恒有改动、push 恒成功），不联网。
 * 返回 spawnSync 结果；若 helper 在调用者 shell 中 cd，第二次迭代的 node 会 MODULE_NOT_FOUND。
 */
function runConvergeLoop(t, helperText) {
	const workspace = makeWorkspace(t);
	const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-runner-"));
	t.after(() => fs.rmSync(runnerTemp, { recursive: true, force: true }));
	fs.mkdirSync(path.join(runnerTemp, "release-meta-wt", ".git"), { recursive: true });
	// 用 stub 替换 release-gate，只验证“第二次迭代在正确 cwd 下能解析并执行到工具”。
	fs.writeFileSync(
		path.join(workspace, "tools", "tools", "release", "release-gate.mjs"),
		'console.log("stub release-gate", process.argv.slice(2).join(" "));\n',
		"utf8",
	);
	const helperFile = path.join(workspace, "recovery-meta-helpers.sh");
	fs.writeFileSync(helperFile, helperText, "utf8");
	const script = `set -euo pipefail
export RELEASE_META_TOKEN=test-token
export GITHUB_REPOSITORY=marktrue-ahu/dsh-mobile-remote
export TAG=v1.2.3
export RUNNER_TEMP=${JSON.stringify(runnerTemp)}
export GITHUB_WORKSPACE=${JSON.stringify(workspace)}
git() {
  case " $* " in
    *" status "*) printf ' M build-policy.json\\n' ;;
  esac
  return 0
}
source ${JSON.stringify(helperFile)}
IFS=',' read -ra kinds <<< "carrier,plugin"
for kind in "\${kinds[@]}"; do
  release_meta_checkout
  node tools/release/release-gate.mjs record-verified --kind "$kind"
  release_meta_push "verified-\${kind}"
done
test "$PWD" = ${JSON.stringify(path.join(workspace, "tools"))}
`;
	return spawnSync("bash", ["--noprofile", "--norc", "-euo", "pipefail", "-c", script], {
		cwd: path.join(workspace, "tools"),
		encoding: "utf8",
		env: { PATH: process.env.PATH, HOME: workspace, TMPDIR: process.env.TMPDIR ?? "/tmp" },
		timeout: 10000,
	});
}

test("recovery job: path: tools checkout is the repository root, and all 19 tool steps use it", () => {
	const document = parseWorkflow(WORKFLOW_TEXT);
	const steps = workflowSteps(document, "recovery");
	const checkouts = steps.filter(
		(step) => String(step.uses ?? "").startsWith("actions/checkout@") && step.with?.path,
	);
	assert.deepEqual(
		checkouts.map((step) => step.with.path).sort(),
		["release", "tools"],
		"recovery job 必须把 tools 与 release 分别检出到 workspace/tools、workspace/release",
	);
	const toolsCheckout = checkouts.find((step) => step.with.path === "tools");
	assert.match(String(toolsCheckout.with.ref), /inputs\.tools_ref/, "tools checkout 必须使用受信 tools_ref");
	const toolSteps = steps.filter(
		(step) => step["working-directory"] === "tools" && typeof step.run === "string",
	);
	assert.equal(toolSteps.length, 19, "recovery job 的 working-directory: tools 步骤数应与 #229 清单一致");
});

test("recovery job: every node/import/require target resolves under path: tools layout", (t) => {
	const workspace = makeWorkspace(t);
	const document = parseWorkflow(WORKFLOW_TEXT);
	assert.deepEqual(layoutViolations(document, workspace), []);

	const recoveryText = workflowSteps(document, "recovery")
		.filter((step) => typeof step.run === "string")
		.map((step) => step.run)
		.join("\n");
	// 这些是「cwd=受信检出仓库根」语义，修复不得把它们一起改掉。
	assert.match(recoveryText, /require\('\.\.\/release\/package\.json'\)/);
	assert.match(recoveryText, /--root \.\.\/release/);
	assert.match(recoveryText, /--root \./);
	// PR-2：release 工具一律位于仓库根 `tools/release/`，不得残留旧根路径。
	assert.match(recoveryText, /\bnode tools\/release\/release-gate\.mjs/);
	assert.match(recoveryText, /\bnode tools\/release\/release-recovery-evidence\.mjs/);
	assert.match(recoveryText, /\bnode tools\/release\/lib\/release-log\.mjs/);
	assert.match(recoveryText, /from "\.\/tools\/release\/lib\/release-policy\.mjs"/);
	assert.match(recoveryText, /\$GITHUB_WORKSPACE\/tools\/tools\/release\/release-gate\.mjs/);
	assert.doesNotMatch(recoveryText, /\bnode tools\/release-gate\.mjs/);
	assert.doesNotMatch(recoveryText, /\bnode tools\/release-recovery-evidence\.mjs/);
	assert.doesNotMatch(recoveryText, /\bnode tools\/lib\/release-log\.mjs/);
	assert.doesNotMatch(recoveryText, /from "\.\/tools\/lib\/release-policy\.mjs"/);
	assert.doesNotMatch(recoveryText, /\$GITHUB_WORKSPACE\/tools\/tools\/release-gate\.mjs/);
	assert.doesNotMatch(recoveryText, /\$GITHUB_WORKSPACE\/tools\/release-gate\.mjs/);
	// 旧写法必须消失，避免回归到 #229 的 ERR_MODULE_NOT_FOUND。
	assert.doesNotMatch(recoveryText, /\bnode release-gate\.mjs/);
	assert.doesNotMatch(recoveryText, /\bnode lib\/release-log\.mjs/);
	assert.doesNotMatch(recoveryText, /\bnode release-recovery-evidence\.mjs/);
	assert.doesNotMatch(recoveryText, /from "\.\/lib\/release-policy\.mjs"/);
});

test("recovery job: layout contract rejects the pre-#239 paths (negative control)", (t) => {
	const workspace = makeWorkspace(t);
	const legacyText = WORKFLOW_TEXT
		.replaceAll('from "./tools/release/lib/release-policy.mjs"', 'from "./tools/lib/release-policy.mjs"')
		.replaceAll("node tools/release/release-recovery-evidence.mjs", "node tools/release-recovery-evidence.mjs")
		.replaceAll("node tools/release/lib/release-log.mjs", "node tools/lib/release-log.mjs")
		.replaceAll("node tools/release/release-gate.mjs", "node tools/release-gate.mjs")
		.replaceAll(
			'node "$GITHUB_WORKSPACE/tools/tools/release/release-gate.mjs"',
			'node "$GITHUB_WORKSPACE/tools/tools/release-gate.mjs"',
		);
	const violations = layoutViolations(parseWorkflow(legacyText), workspace);
	assert.ok(violations.length >= 5, `旧写法必须被抓住，实际只发现 ${violations.length} 处`);
	for (const expected of [
		"lib/release-policy.mjs",
		"release-recovery-evidence.mjs",
		"lib/release-log.mjs",
		"release-gate.mjs",
		"$GITHUB_WORKSPACE/tools/tools/release-gate.mjs",
	]) {
		assert.ok(
			violations.some((entry) => entry.includes(expected)),
			`负例未抓住 ${expected}: ${JSON.stringify(violations)}`,
		);
	}
});

test("recovery helper: release_meta_push keeps caller cwd so two-arm converge loop survives", (t) => {
	const helper = recoveryHelperText();
	// helper 被 source 到调用者 shell：任何裸 cd 都会污染 converge 循环后续迭代的 cwd。
	assert.doesNotMatch(helper, /^\s*cd\s+/m, "sourced helper 不得在调用者 shell 中 cd");
	assert.match(helper, /git -C "\$RELEASE_META_WT" status/);
	assert.match(helper, /git -C "\$RELEASE_META_WT" config/);
	assert.match(helper, /git -C "\$RELEASE_META_WT" add/);
	assert.match(helper, /git -C "\$RELEASE_META_WT" commit/);
	assert.match(helper, /git -C "\$RELEASE_META_WT" push/);

	const ok = runConvergeLoop(t, helper);
	assert.equal(ok.status, 0, ok.stderr || ok.stdout);
	assert.match(ok.stdout, /stub release-gate record-verified --kind carrier/);
	assert.match(ok.stdout, /stub release-gate record-verified --kind plugin/);

	// 负例：把 git -C 改回旧写法（先 cd 到 release-meta-wt，再裸 git），第二次迭代必须失败。
	const legacy = helper
		.replace('local action="$1"\n', 'local action="$1"\n  cd "$RELEASE_META_WT"\n')
		.replaceAll('git -C "$RELEASE_META_WT" ', "git ");
	assert.match(legacy, /^\s*cd "\$RELEASE_META_WT"$/m);
	const bad = runConvergeLoop(t, legacy);
	assert.notEqual(bad.status, 0, "旧写法应在第二次迭代因 cwd 污染失败");
	assert.match(`${bad.stdout}\n${bad.stderr}`, /release-gate\.mjs|Cannot find module|MODULE_NOT_FOUND/);
});
