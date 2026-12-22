// `.github/workflows/publish-npm.yml` 的**发布政策**契约测试（issue #43 / 设计稿 §5.2、§6、§11）。
//
// m10：真正解析 workflow YAML（本地无 yaml 依赖，用 test/helpers/workflow-yaml.mjs 的
// 最小子集解析器 + 结构断言），并：
//   - 对每个 `run:` 块跑 `bash -n`；
//   - 对内联 `node -e` / `node --input-type=module -e` 跑 `node --check`；
//   - 拒绝同一 run 块内引用本块刚写入 $GITHUB_ENV 的键（B1 回归）。
//
// 判定逻辑本身由 release-policy / release-gate 测试覆盖；这里确保 workflow 按设计稿的
// 顺序与 fail-closed 语义编排。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
	checkNodeSnippetsSyntax,
	checkRunBlocksBashSyntax,
	nodeSnippets,
	parseWorkflowFile,
	runBlocks,
	sameBlockEnvReferences,
	workflowSteps,
} from "./helpers/workflow-yaml.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKFLOW_FILE = path.join(ROOT, ".github", "workflows", "publish-npm.yml");
const WORKFLOW_TEXT = fs.readFileSync(WORKFLOW_FILE, "utf8");
const WORKFLOW = parseWorkflowFile(WORKFLOW_FILE);
const STEPS = workflowSteps(WORKFLOW);
const BLOCKS = runBlocks(WORKFLOW);
// publish 与 recovery 两个 job 的 run 块都要被检查（#221 起同文件双入口）。
const ALL_BLOCKS = [...BLOCKS, ...runBlocks(WORKFLOW, "recovery")];
const GATE = fs.readFileSync(path.join(ROOT, "tools", "release", "release-gate.mjs"), "utf8");

function stepByName(name) {
	const step = STEPS.find((candidate) => candidate.name === name);
	assert.ok(step, `workflow 缺少步骤 ${name}`);
	return step;
}

function blockByName(name, document = WORKFLOW, jobId = "publish") {
	const block = runBlocks(document, jobId).find((candidate) => candidate.name === name);
	assert.ok(block, `workflow 缺少 run 块 ${name}`);
	return block;
}

/** 仅执行从真实 workflow 抽取的校验 bash 块（临时 GITHUB_ENV、最小环境、无 token/网络命令）。 */
function runGuardBlock(name, env = {}, jobId = "publish") {
	const block = blockByName(name, WORKFLOW, jobId);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wf-guard-"));
	const githubEnv = path.join(dir, "github-env");
	try {
		const result = spawnSync("bash", ["-c", block.run], {
			cwd: ROOT,
			env: {
				PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
				HOME: dir,
				TMPDIR: dir,
				GITHUB_ENV: githubEnv,
				...env,
			},
			encoding: "utf8",
		});
		const envText = fs.existsSync(githubEnv) ? fs.readFileSync(githubEnv, "utf8") : "";
		return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", envText };
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

function commandLines(block) {
	return block.run
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("#"))
		.join("\n");
}

function outputOf(result) {
	return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

test("workflow: YAML parses and keeps required triggers/permissions/concurrency", () => {
	assert.equal(WORKFLOW.name, "Publish npm release");
	// #221 R04/R06：恢复入口合并进同一 workflow（Trusted Publisher 绑定文件名），
	// 因此 trigger 同时有 tag push 与 workflow_dispatch。
	assert.deepEqual(Object.keys(WORKFLOW.on).sort(), ["push", "workflow_dispatch"]);
	assert.deepEqual(WORKFLOW.on.push, { tags: ["v*"] });
	const dispatchInputs = WORKFLOW.on.workflow_dispatch.inputs;
	assert.deepEqual(Object.keys(dispatchInputs).sort(), ["action", "confirmation", "operator", "reason", "run_id", "tag", "tools_ref"]);
	// #221 P2-2：本人确认是必填 dispatch 输入（不是 workflow 常量），且语义词表写在 description。
	assert.equal(dispatchInputs.confirmation.required, "true");
	assert.match(String(dispatchInputs.confirmation.description), /resume-plugin → no-extra-manual-publish/);
	assert.match(String(dispatchInputs.confirmation.description), /converge → converge-tag/);
	assert.match(String(dispatchInputs.confirmation.description), /terminate → terminate-tag/);
	// #221 P2-1：tools_ref 描述必须与实现一致（vars 或 dispatch SHA；arm.toolsCommit 仅审计）。
	assert.match(String(dispatchInputs.tools_ref.description), /vars\.RELEASE_TRUSTED_TOOLS_REF/);
	assert.match(String(dispatchInputs.tools_ref.description), /dispatch 所在提交/);
	assert.doesNotMatch(String(dispatchInputs.tools_ref.description), /且等于账本 am?r?m?\.?toolsCommit/);
	assert.equal(dispatchInputs.action.type, "choice");
	assert.deepEqual(dispatchInputs.action.options, ["resume-plugin", "converge", "terminate"]);
	assert.equal(dispatchInputs.tools_ref.required, "true");
	assert.equal(dispatchInputs.registry, undefined, "不得允许 registry override");
	// 两个 job 的写身份/审计权限都在同一个受信 workflow 内。
	assert.deepEqual(WORKFLOW.permissions, { contents: "write", "id-token": "write", actions: "read" });
	// 恢复读首发 run 的 artifact 需要 actions:read。
	assert.equal(WORKFLOW.concurrency.group, "npm-publish");
	assert.equal(WORKFLOW.concurrency["cancel-in-progress"], "false");
	assert.ok(STEPS.length >= 25, `步骤数量异常: ${STEPS.length}`);
	const names = STEPS.map((step) => step.name);
	assert.equal(new Set(names).size, names.length, "步骤名不得重复");
	for (const step of STEPS) assert.ok(step.name, "每个步骤必须有 name");
	assert.deepEqual(Object.keys(WORKFLOW.jobs ?? {}), ["publish", "recovery"]);
});

test("workflow: B1 regression — no run block references GITHUB_ENV keys written in the same block", () => {
	for (const block of ALL_BLOCKS) {
		assert.deepEqual(
			sameBlockEnvReferences(block.run),
			[],
			`步骤「${block.name}」在同一 shell 里引用了本步骤写入 $GITHUB_ENV 的变量（GITHUB_ENV 只对后续步骤生效）`,
		);
	}
	// 检测器自检：合成坏块必须被拒绝。
	const broken = 'echo "STATE=fresh" >> "$GITHUB_ENV"\necho "$STATE"';
	assert.deepEqual(sameBlockEnvReferences(broken), ["STATE"]);

	// release-gate prepare 写入的键（B1 现场）：同一块里不得引用。
	const prepareBlock = blockByName("Decide publish state, build frontier, and dist-tag movements");
	const gateEnvKeys = [
		"TAG", "TAG_KIND", "PLUGIN_VERSION", "PLUGIN_TAG", "PLUGIN_PUBLISH_TAG", "PLUGIN_STAGING_TAG",
		"APP_VERSION", "BUILD", "CARRIER_VERSION", "STATE", "WATERMARK", "FRONTIER",
		"APP_CURRENT", "APP_DECISION", "LATEST_BEFORE", "LATEST_DECISION", "CHANNEL_CURRENT",
		"CHANNEL_DECISION", "LEFTOVER_INTENT_STATUS",
	];
	for (const key of gateEnvKeys) {
		assert.doesNotMatch(
			prepareBlock.run,
			new RegExp(`\\$\\{?${key}\\b`),
			`release-gate prepare 步骤不得在同类 shell 中引用 $${key}`,
		);
	}
	assert.doesNotMatch(prepareBlock.run, /echo "state=\$\{STATE\}/, "B1 的同类 shell echo 必须删除");
});

test("workflow: every run block passes bash -n; every inline node snippet passes node --check", () => {
	// #221：恢复 job 的 run 块同样必须真实可执行（bash -n / node --check 都覆盖两个 job）。
	const bashFailures = checkRunBlocksBashSyntax(ALL_BLOCKS);
	assert.deepEqual(bashFailures, [], `bash -n 失败: ${JSON.stringify(bashFailures)}`);
	const nodeFailures = checkNodeSnippetsSyntax(ALL_BLOCKS);
	assert.deepEqual(nodeFailures, [], `node --check 失败: ${JSON.stringify(nodeFailures)}`);
	assert.ok(nodeSnippets(blockByName("Validate tag and version pairing").run).length > 0);
	// 恢复 job 的每个 run 块也必须被解析并检查。
	const recoveryBlocks = runBlocks(WORKFLOW, "recovery");
	assert.ok(recoveryBlocks.length >= 15, `恢复 job 的 run 块数量异常: ${recoveryBlocks.length}`);
	assert.ok(recoveryBlocks.some((block) => block.name === "Decide what this dispatch is allowed to do (plan)"));
	// 恢复 job 内联 node/py 片段：recovery-plan 不内联 node，但 gh/edge 命令必须在 bash -n 覆盖内。
	assert.deepEqual(checkRunBlocksBashSyntax(recoveryBlocks), []);
});

test("workflow: #232 tag identity and ancestry are stable-only — release/v<core>", () => {
	const ancestry = blockByName("Enforce tag ancestry (stable → release/vX.Y.Z)").run;
	assert.match(ancestry, /branch="release\/v\$\{CORE_VERSION\}"/);
	assert.match(ancestry, /merge-base --is-ancestor "\$GITHUB_SHA" "refs\/remotes\/origin\/\$\{branch\}"/);
	assert.match(ancestry, /release-branch-core-mismatch/);
	assert.match(ancestry, /release-branch-missing/);
	assert.match(ancestry, /stable tag reachability OK/);
	assert.doesNotMatch(ancestry, /origin\/develop|alpha tag|rc\/stable|tag-kind-unsupported/);
	assert.doesNotMatch(WORKFLOW_TEXT, /branch -r --contains/, "不得用 contains 推断来源分支语义");

	// n5：PACKAGE_NAME 从 package.json 派生（不再硬编码在 workflow env）。
	assert.equal(WORKFLOW.env.PACKAGE_NAME, undefined, "PACKAGE_NAME 不得硬编码");
	const resolve = blockByName("Resolve release tag kind and version").run;
	assert.match(resolve, /readFileSync\("\.\/package\.json", "utf8"\)/);
	assert.match(resolve, /`PACKAGE_NAME=\$\{pkg\.name\}`/);
	assert.match(resolve, /parsed\.kind !== "stable"/);
	assert.match(resolve, /public-stable-only/);
	assert.match(resolve, /pluginTag !== "latest"/);
	const validate = blockByName("Validate tag and version pairing").run;
	assert.match(validate, /parseReleaseTag/);
	assert.match(validate, /parsed\.kind !== "stable"/);
	assert.match(validate, /pkg\.version !== pluginVersion/);
	assert.match(validate, /public-stable-only/);
	assert.match(validate, /exactCarrierAliasChecks/);
});

test("workflow: release-meta is the only authority; missing/diverged fails closed (m2 real second remote)", () => {
	const meta = blockByName("Fetch and validate release-meta authority").run;
	assert.match(meta, /git fetch origin '\+refs\/heads\/release-meta:refs\/remotes\/origin\/release-meta' --no-tags/);
	assert.match(meta, /git show refs\/remotes\/origin\/release-meta:build-policy\.json > "\$RUNNER_TEMP\/build-policy\.json"/);
	assert.match(meta, /release-meta-missing/);
	assert.match(meta, /release-meta-diverged/);
	assert.match(meta, /parseBuildPolicy/);
	assert.match(meta, /RELEASE_META_SOURCE=origin\/release-meta/);
	assert.doesNotMatch(WORKFLOW_TEXT, /cat\s+build-policy\.json/, "不得读取 tag 工作树内的副本");
	// m2：第二远端必须真正 git remote add + fetch；URL 来自 vars.*_URL。
	assert.match(meta, /git remote add "\$secondary" "\$RELEASE_META_SECONDARY_REMOTE_URL"/);
	assert.match(meta, /git fetch "\$secondary" "\+refs\/heads\/release-meta:refs\/remotes\/\$\{secondary\}\/release-meta"/);
	assert.match(meta, /cmp -s "\$RUNNER_TEMP\/build-policy\.json" "\$RUNNER_TEMP\/build-policy\.secondary\.json"/);
	assert.match(WORKFLOW_TEXT, /vars\.RELEASE_META_SECONDARY_REMOTE_URL/);
	assert.doesNotMatch(WORKFLOW_TEXT, /vars\.RELEASE_META_SECONDARY_REMOTE\s+\}\}/, "不得保留无实现的 remote 名变量");
});

test("workflow: publish state decided before dynamic channel guards; fully-published rerun is read-only", () => {
	const prepare = stepByName("Decide publish state, build frontier, and dist-tag movements");
	assert.match(prepare.run, /node tools\/release\/release-gate\.mjs prepare/);
	assert.match(prepare.run, /--github-env "\$GITHUB_ENV"/);
	assert.equal(stepByName("Fully-published rerun read-only verification").if, "${{ env.STATE == 'fully-published' }}");
	const readonlyRun = blockByName("Fully-published rerun read-only verification").run;
	assert.match(readonlyRun, /verify-readonly/);
	assert.match(readonlyRun, /no publish, no dist-tag changes/);
	const readonlyIndex = STEPS.indexOf(stepByName("Fully-published rerun read-only verification"));
	const buildIndex = STEPS.indexOf(stepByName("Build signed Android APK"));
	assert.ok(readonlyIndex < buildIndex, "只读成功路径必须先于重构建步骤");

	const publishSteps = [
		"Publish carrier",
		"Publish plugin",
		"Set and verify channel / app / latest dist-tags",
		"Record release intent (submitted) in release-meta",
		"Assert BUILD matches packaged manifest and carrier",
		"Verify published tarball integrity",
		"Mark release intent published",
	];
	for (const name of publishSteps) {
		assert.equal(stepByName(name).if, "${{ env.STATE != 'fully-published' }}", `${name} 必须跳过 fully-published 重跑`);
	}
	assert.doesNotMatch(WORKFLOW_TEXT, /ALL_TAG_MAX|all-tag max|tag max/i, "不得使用全量 tag 最大值作 CI 判据");
});

test("workflow: build frontier comes from release-gate (never full tag max)", () => {
	const prepareIndex = STEPS.indexOf(stepByName("Decide publish state, build frontier, and dist-tag movements"));
	const publishIndex = STEPS.indexOf(stepByName("Publish carrier"));
	assert.ok(prepareIndex < publishIndex, "build/frontier 校验必须早于任何 publish");
	assert.match(GATE, /assertNewBuild\(/);
	assert.match(GATE, /PUBLISH_STATES\.FULLY_PUBLISHED/);
	assert.match(GATE, /classifyPublishState\(/);
});

test("workflow: app pointer pre-compared and moved only forward (never `--tag app` unconditionally)", () => {
	const carrier = blockByName("Publish carrier").run;
	assert.match(carrier, /--tag "\$CARRIER_PUBLISH_TAG"/);
	// #220 收口：publish 一律 staging，app 只能由核验后的 dist-tag 步骤移动。
	assert.match(GATE, /CARRIER_PUBLISH_TAG: "app-staging"/);
	assert.doesNotMatch(GATE, /CARRIER_PUBLISH_TAG: result\.appDecision/);
	assert.match(GATE, /appDistTagDecision/);
	const tags = blockByName("Set and verify channel / app / latest dist-tags").run;
	assert.match(tags, /if \[\[ "\$APP_DECISION" == "move" \]\]; then[\s\S]*?npm dist-tag add "\$PACKAGE_NAME@\$CARRIER_VERSION" app/);
	assert.match(tags, /app dist-tag stays at newer\/equal carrier/);
	assert.match(tags, /--app-decision "\$APP_DECISION"/);
	assert.match(tags, /--app-before/);
});

test("workflow: #232 公网 dist-tags 只动 stable latest 与 app；无动态预发布通道写/清理", () => {
	const tags = blockByName("Set and verify channel / app / latest dist-tags").run;
	assert.match(tags, /\[\[ "\$TAG_KIND" == "stable" && "\$PLUGIN_TAG" == "latest" \]\]/);
	assert.match(tags, /public-release-coordinate-mismatch/);
	assert.match(tags, /npm dist-tag add "\$PACKAGE_NAME@\$PLUGIN_VERSION" latest/);
	assert.match(tags, /npm dist-tag add "\$PACKAGE_NAME@\$CARRIER_VERSION" app/);
	assert.match(tags, /latest dist-tag stays at newer\/equal version/);
	assert.match(tags, /latest-decision-invalid/);
	assert.doesNotMatch(tags, /case "\$\{CHANNEL_DECISION:-move\}"|PLUGIN_STAGING_TAG|prerelease never moves latest|channel is NOT moved|npm dist-tag add[^\n]*"\$PLUGIN_TAG"/);
	assert.match(tags, /--channel-decision "\$\{CHANNEL_DECISION:-move\}"/);
	assert.match(tags, /--channel-before "\$\{CHANNEL_CURRENT:-\}"/);
	assert.equal((tags.match(/npm dist-tag rm "\$PACKAGE_NAME" app-staging/g) ?? []).length, 1);
	assert.equal((tags.match(/npm dist-tag rm "\$PACKAGE_NAME" release-staging/g) ?? []).length, 1);
	assert.doesNotMatch(tags, /npm dist-tag rm "\$PACKAGE_NAME" "\$PLUGIN_STAGING_TAG"/);
	assert.match(GATE, /channelDistTagDecision/);
	assert.match(GATE, /PLUGIN_PUBLISH_TAG: stagingTag/);
	assert.match(GATE, /const stagingTag = "release-staging"/);
	assert.match(blockByName("Publish plugin").run, /--tag "\$PLUGIN_PUBLISH_TAG"/);

	// recovery 收敛同样只动 stable latest/app 与固定 staging 清理（历史预发布只能 terminate）。
	const converge = blockByName("Converge channel / app / latest (forward-only, never publish)", WORKFLOW, "recovery").run;
	assert.match(converge, /\[\[ "\$TAG_KIND" == "stable" && "\$PLUGIN_TAG" == "latest" \]\]/);
	assert.match(converge, /public-release-coordinate-mismatch/);
	assert.match(converge, /npm dist-tag add "\$PACKAGE_NAME@\$PLUGIN_VERSION" latest/);
	assert.match(converge, /npm dist-tag add "\$PACKAGE_NAME@\$CARRIER_VERSION" app/);
	assert.match(converge, /latest stays at newer\/equal version/);
	assert.match(converge, /latest-decision-invalid/);
	assert.doesNotMatch(converge, /CHANNEL_DECISION|npm dist-tag add[^\n]*"\$PLUGIN_TAG"|npm dist-tag rm "\$PACKAGE_NAME" "\$PLUGIN_STAGING_TAG"/);
	assert.equal((converge.match(/npm dist-tag rm "\$PACKAGE_NAME" app-staging/g) ?? []).length, 1);
	assert.equal((converge.match(/npm dist-tag rm "\$PACKAGE_NAME" release-staging/g) ?? []).length, 1);
});

test("workflow: #232 latest 仅按决策 move/keep；公网无预发布 latest/通道写路径", () => {
	const tags = blockByName("Set and verify channel / app / latest dist-tags").run;
	assert.match(tags, /if \[\[ "\$LATEST_DECISION" == "move" \]\]; then[\s\S]*?npm dist-tag add "\$PACKAGE_NAME@\$PLUGIN_VERSION" latest/);
	assert.match(tags, /elif \[\[ "\$LATEST_DECISION" == "keep" \]\]; then[\s\S]*?latest dist-tag stays at newer\/equal version/);
	assert.match(tags, /--latest-decision "\$LATEST_DECISION"/);
	assert.match(tags, /--app-decision "\$APP_DECISION"/);
	assert.match(tags, /--app-before/);
	assert.match(tags, /--latest-before/);
	assert.match(GATE, /PLUGIN_PUBLISH_TAG: stagingTag/);
	// 发布 env 不得出现消费者通道名作为 publish tag。
	assert.doesNotMatch(GATE, /PLUGIN_PUBLISH_TAG: result\.pluginTag/);
	assert.doesNotMatch(WORKFLOW_TEXT, /--tag latest[\s\\]/);
	assert.doesNotMatch(WORKFLOW_TEXT, /prerelease never moves latest|channel is NOT moved|npm dist-tag add "\$PACKAGE_NAME@\$PLUGIN_VERSION" "\$PLUGIN_TAG"/);
});

test("workflow: release intent before publish; unknown blocks; m7 leftover-intent recovery is reported", () => {
	// #220 S1 更新：残留未结意图不再只打 warning 就放行——verify-readonly 以 exit 2（manual）
	// 阻断并给出 §10.3 的证据化恢复指引；workflow 只提示，不自动关闭意图（写 release-meta
	// 需要独立授权）。
	const intentIndex = STEPS.indexOf(stepByName("Record release intent (submitted) in release-meta"));
	const carrierIndex = STEPS.indexOf(stepByName("Publish carrier"));
	assert.ok(intentIndex < carrierIndex, "发布意图必须在 npm publish 之前写入 release-meta");
	const intent = blockByName("Record release intent (submitted) in release-meta").run;
	// #220 S1-6：期望 integrity 由产物字节推导（--carrier-file），不允许手填字符串。
	assert.match(intent, /record-intent[\s\S]*?--tag "\$TAG"[\s\S]*?--carrier-file "\$carrier_file"/);
	assert.match(intent, /--manifest dsh-mobile-app\/dist\/manifest\.json/);
	// #220 收口：首发必须封存插件期望（恢复对照它，而不是「已存在的 arm」）。
	assert.match(intent, /--plugin-file "\$plugin_file"/);
	assert.match(intent, /--run-id "\$GITHUB_RUN_ID"/);
	assert.doesNotMatch(intent, /--integrity "\$integrity"/);
	// #220 S1.5：CI 不得再用「无证据 --resume」复用 open intent；恢复必须走证据出口。
	assert.doesNotMatch(intent, /record-intent[\s\S]*?--resume/);
	assert.match(WORKFLOW_TEXT, /--resume 续发插件 \/ --abandon/);
	assert.match(WORKFLOW_TEXT, /release-visibility-unknown/);
	assert.match(WORKFLOW_TEXT, /release_meta_mark unknown/);
	// #221 R03 更新：unknown/conflict 的发布结果也要进入只读等待（不再立刻退出），
	// 超时统一以 release-visibility-unknown 阻断并提示禁止重发。
	assert.match(WORKFLOW_TEXT, /result unknown → read-only wait only, never republish/);
	assert.match(WORKFLOW_TEXT, /release-visibility-unknown: (Carrier|Plugin) 在单制品等待\/总预算内仍不可见/);
	// #220 S1-5：E409/staged 与 rejected 码的白名单移到 tools/release/lib/release-log.mjs（纯函数可测），
	// workflow 只按结构化分类分支，不再从日志原文里 grep。
	assert.match(WORKFLOW_TEXT, /conflict\)[\s\S]*?read-only wait only, never republish/);
	assert.match(fs.readFileSync(path.join(ROOT, "tools", "release", "lib", "release-log.mjs"), "utf8"), /E409/);
	assert.match(WORKFLOW_TEXT, /--tag "\$TAG" --status published --note "dist-tags verified"/);
	assert.match(WORKFLOW_TEXT, /--integrity "\$remote_integrity"/);
	assert.match(WORKFLOW_TEXT, /release-meta-write-token-missing/);
	// m7 + #220 S1：fully-published 重跑必须检测残留未结意图，并以 manual 阻断（不再只读 PASS）。
	const readonly = blockByName("Fully-published rerun read-only verification").run;
	assert.match(readonly, /verify-readonly/);
	assert.match(readonly, /readonly_rc/);
	assert.match(readonly, /intent-open-needs-resume/);
	assert.match(readonly, /channel-not-converged/);
	assert.match(readonly, /mark-intent --status published/);
	assert.match(readonly, /docs\/10-release\.md §10\.3/);
	// 只读步骤不得自动写：不调用 helper、不推送 release-meta。
	assert.doesNotMatch(readonly, /release_meta_(mark|push|checkout)/);
	assert.match(GATE, /leftoverIntent/);
	assert.match(GATE, /intent-open-needs-resume/);
	assert.match(GATE, /channelConvergence/);
});

test("workflow: #220 S1-5 不 tail/cat/上传原始 npm 日志，失败只用结构化字段", () => {
	// 补充断言（行为级覆盖见 test/release-log.test.mjs）。
	assert.doesNotMatch(WORKFLOW_TEXT, /cat\s+"?\$publish_log/);
	assert.doesNotMatch(WORKFLOW_TEXT, /tail\s+[^\n]*publish_log/);
	assert.doesNotMatch(WORKFLOW_TEXT, /upload-artifact[\s\S]{0,400}(log|logs)/i, "不得上传发布日志");
	assert.match(WORKFLOW_TEXT, /release-log\.mjs classify --log "\$publish_log"/);
	assert.doesNotMatch(WORKFLOW_TEXT, /sed -n 's\/\^npm error code \/\/p'/);
	// 失败消息里只允许白名单码/分类变量，不得拼日志内容。
	for (const line of WORKFLOW_TEXT.split("\n").filter((entry) => entry.includes("::error::") || entry.includes("::warning::"))) {
		assert.doesNotMatch(line, /\$publish_log|c\$publ|grep |tail |head /, line);
	}
});

test("#220 S2-lite：每次 npm publish 之前先 arm（写不进就不发），verified 后才动标签", () => {
	const names = STEPS.map((step) => step.name);
	const indexOf = (name) => {
		const index = names.indexOf(name);
		assert.ok(index >= 0, `缺少步骤 ${name}`);
		return index;
	};
	const armCarrier = indexOf("Arm carrier before publish (write-ahead ledger)");
	const publishCarrier = indexOf("Publish carrier");
	const verifiedCarrier = indexOf("Record carrier verified (registry SRI)");
	const armPlugin = indexOf("Arm plugin before publish (write-ahead ledger)");
	const publishPlugin = indexOf("Publish plugin");
	const verifiedPlugin = indexOf("Record plugin verified (registry SRI)");
	const seal = indexOf("Seal immutable artifacts for recovery");
	const integrity = indexOf("Verify published tarball integrity");
	const tags = indexOf("Set and verify channel / app / latest dist-tags");
	const published = indexOf("Mark release intent published");
	assert.ok(seal < publishCarrier, "双产物必须在发布前封存（恢复要原始字节）");
	assert.ok(armCarrier < publishCarrier, "carrier arm 必须在发布之前");
	assert.ok(publishCarrier < verifiedCarrier, "verified 必须在可见之后");
	assert.ok(verifiedCarrier < armPlugin, "carrier 核销后才能 arm 插件");
	assert.ok(armPlugin < publishPlugin, "插件 arm 必须在发布之前");
	assert.ok(publishPlugin < verifiedPlugin);
	assert.ok(verifiedPlugin < integrity, "先写 verified，再核完整性");
	assert.ok(integrity < tags, "身份核验必须早于任何消费者通道移动（审查 P1-4）");
	assert.ok(tags < published);

	const carrierArmBlock = blockByName("Arm carrier before publish (write-ahead ledger)").run;
	assert.match(carrierArmBlock, /record-arm[\s\S]*?--kind carrier[\s\S]*?--run-id "\$GITHUB_RUN_ID"/);
	assert.match(carrierArmBlock, /release_meta_push "arm-carrier"/);
	const pluginArmBlock = blockByName("Arm plugin before publish (write-ahead ledger)").run;
	assert.match(pluginArmBlock, /record-arm[\s\S]*?--kind plugin[\s\S]*?--plugin-file/);
	assert.ok(pluginArmBlock.includes("release_meta_push"), "arm 必须推送权威 ledger");
	// 发布步骤不得在 arm 失败后继续（arm 是独立步骤且 set -e 失败即停）。
	for (const block of [carrierArmBlock, pluginArmBlock]) {
		assert.doesNotMatch(block, /npm publish/);
	}
	// #220 收口：每次 npm publish 之前断言只写 staging（消费者通道只能由 dist-tag 移动）。
	assert.match(blockByName("Publish carrier").run, /assert-staging --publish-tag "\$CARRIER_PUBLISH_TAG"/);
	assert.match(blockByName("Publish plugin").run, /assert-staging --publish-tag "\$PLUGIN_PUBLISH_TAG"/);
	assert.match(GATE, /CARRIER_PUBLISH_TAG: "app-staging"/);
});

test("#221 R04/R06：恢复入口并入 publish-npm.yml（旧 resume-release.yml 退役），只发原封存插件一次", () => {
	// 旧入口已退役：npm Trusted Publisher 按 workflow 文件名绑定，新增 workflow 很可能拿不到写身份；
	// 保留旧文件会让「无写身份却看起来能恢复」的入口长期存在。
	assert.equal(fs.existsSync(path.join(ROOT, ".github", "workflows", "resume-release.yml")), false, "旧恢复入口必须退役");

	const publishJob = WORKFLOW.jobs.publish;
	const recoveryJob = WORKFLOW.jobs.recovery;
	assert.ok(recoveryJob, "缺少受权恢复 job");
	// 正常路径与恢复互斥：push 只跑 publish，dispatch 只跑 recovery。
	assert.equal(publishJob.if, "${{ github.event_name == 'push' }}");
	assert.equal(recoveryJob.if, "${{ github.event_name == 'workflow_dispatch' }}");
	// 同一 workflow 顶层 concurrency → 正常与恢复（含跨 tag）天然串行。
	assert.equal(WORKFLOW.concurrency.group, "npm-publish");
	assert.equal(WORKFLOW.concurrency["cancel-in-progress"], "false");

	// 只看 recovery job 自己的 run 块（整体文件里 publish job 当然有 carrier arm）。
	const blocks = runBlocks(WORKFLOW, "recovery");
	const recoveryText = blocks.map((block) => block.run).join("\n");
	for (const block of blocks) {
		assert.doesNotMatch(block.run, /\$\{\{\s*inputs\./, `步骤「${block.name}」直接插值 inputs`);
	}
	const steps = workflowSteps(WORKFLOW, "recovery");
	const names = steps.map((step) => step.name);
	const indexOf = (name) => {
		const index = names.indexOf(name);
		assert.ok(index >= 0, `恢复 job 缺少步骤 ${name}`);
		return index;
	};
	const plan = indexOf("Decide what this dispatch is allowed to do (plan)");
	const evidence = indexOf("Collect read-only recovery evidence (CI history + artifacts + tag binding)");
	const carrierVerify = indexOf("Verify carrier arm and persist it (no rebuild, no re-record)");
	const download = indexOf("Download original sealed plugin bytes and verify against sealed expectation");
	const authorizeResume = indexOf("Authorize resume (evidence + maintainer confirmation, one-shot)");
	const prepareResume = indexOf("Decide publish state (resume mode, latest ledger only)");
	const armPlugin = indexOf("Arm plugin before publish (write-ahead ledger)");
	const publishPlugin = indexOf("Publish original plugin bytes (staging only, exactly once)");
	const verifiedPlugin = indexOf("Record plugin verified (registry SRI) and persist");
	const authorizeConverge = indexOf("Authorize pointer convergence (one-shot, needs separate dispatch)");
	const prepareRepair = indexOf("Prepare repair decisions (fully visible, latest ledger, zero publish)");
	const tags = indexOf("Converge channel / app / latest (forward-only, never publish)");
	const markPublished = indexOf("Mark release intent published (both verified + channel convergence)");
	const terminate = indexOf("Terminate tag with evidence (no publish, no dist-tag move)");

	// 证据先于 plan；plan 先于任何写动作。
	assert.ok(evidence < plan, "证据采集必须先于 plan");
	assert.ok(plan < carrierVerify && plan < authorizeResume && plan < authorizeConverge && plan < terminate);
	assert.ok(carrierVerify < authorizeResume, "carrier 核销必须先于 resume 授权");
	assert.ok(download < authorizeResume, "先校验原封存字节再授权");
	assert.ok(authorizeResume < prepareResume && prepareResume < armPlugin && armPlugin < publishPlugin);
	assert.ok(publishPlugin < verifiedPlugin && verifiedPlugin < tags && tags < markPublished);
	assert.ok(authorizeConverge < prepareRepair && prepareRepair < tags, "converge 先授权/决策再动标签");
	assert.ok(tags < markPublished);
	// 只发插件：恢复 job 不得出现载体制品构建或 carrier 的 record-arm。
	assert.doesNotMatch(recoveryText, /--kind carrier[\s\S]{0,80}record-arm|record-arm[\s\S]{0,120}--kind carrier/);
	assert.doesNotMatch(recoveryText, /flutter|gradle|build-app-carrier|package-release\.sh/);
	assert.match(recoveryText, /--kind plugin/);
	assert.match(recoveryText, /verify-artifact/);
	assert.match(recoveryText, /gh run download/);
	assert.match(recoveryText, /release-artifacts-/);
	// 证据 + 独立授权 + 本人确认；tools_ref 是受信工具版本，不能是任意 SHA。
	assert.match(recoveryText, /--resume --operator "\$RECOVERY_OPERATOR"/);
	assert.match(recoveryText, /--evidence "\$RUNNER_TEMP\/recovery-evidence\.json"/);
	assert.match(recoveryText, /--confirm-no-manual-publish/);
	assert.match(recoveryText, /--converge --operator/);
	assert.match(recoveryText, /--abandon --operator/);
	assert.match(recoveryText, /--confirm-terminate/);
	assert.match(recoveryText, /--tools-ref "\$TOOLS_REF"/);
	assert.match(recoveryText, /recovery-plan/);
	assert.match(recoveryText, /tools-ref-not-trusted/);
	assert.match(recoveryText, /tag-data-checkout-mismatch/);
	// #221 P2-2：确认来自 dispatch input，按 action 精确校验并透传，不得硬编码常量。
	assert.match(recoveryText, /IN_CONFIRMATION/);
	assert.match(recoveryText, /invalid-confirmation/);
	assert.match(recoveryText, /resume-plugin\) \[\[ "\$IN_CONFIRMATION" == "no-extra-manual-publish" \]\]/);
	assert.match(recoveryText, /converge\)      \[\[ "\$IN_CONFIRMATION" == "converge-tag" \]\]/);
	assert.match(recoveryText, /terminate\)     \[\[ "\$IN_CONFIRMATION" == "terminate-tag" \]\]/);
	assert.match(recoveryText, /--confirm-no-manual-publish "\$RECOVERY_CONFIRMATION"/);
	assert.match(recoveryText, /--confirm-terminate "\$RECOVERY_CONFIRMATION"/);
	assert.doesNotMatch(recoveryText, /--confirm-no-manual-publish "维护者/);
	assert.doesNotMatch(recoveryText, /--confirm-terminate "维护者/);
	// NIT：reason 长度与 record-intent 的 10-200 对齐。
	assert.match(recoveryText, /-ge 10 && "\$\{#IN_REASON\}" -le 200|-ge 10 && "\$\{#IN_REASON\}" -le 200/);

	// #221 P1-1：converge 前先把「已发布但未核销的臂」按 registry 实测核销（零 publish），
	// 且必须早于收敛授权；resume/terminate 对 plugin armed 仍拒绝（由 gate 保证）。
	const verifyArmed = indexOf("Verify already-published but unverified arm(s) before converge (no publish)");
	assert.ok(verifyArmed < authorizeConverge, "armed 臂核销必须早于 converge 授权");
	assert.ok(verifyArmed > plan, "armed 臂核销必须在 plan 之后");
	const armedBlock = blockByName("Verify already-published but unverified arm(s) before converge (no publish)", WORKFLOW, "recovery");
	assert.match(armedBlock.run, /RECOVERY_ARMED_KINDS/);
	assert.match(armedBlock.run, /record-verified[\s\S]*--kind "\$kind"/);
	assert.match(armedBlock.run, /release_meta_push "verified-\$\{kind\}"/);
	assert.equal((armedBlock.run.match(/npm publish/g) ?? []).length, 0, "核销路径不得发布");
	assert.match(String(armedBlock.step.if), /RECOVERY_PLAN == 'converge'/);
	assert.match(String(armedBlock.step.if), /RECOVERY_ARMED_KINDS != ''/);

	// P2-5：recovery job timeout 与总预算对齐（≥190 + 余量）。
	assert.equal(recoveryJob["timeout-minutes"], "210");

	// 恢复同样走只读等待（R03）与 staging-only publish。
	const publishBlock = blockByName("Publish original plugin bytes (staging only, exactly once)", WORKFLOW, "recovery");
	assert.match(publishBlock.run, /assert-staging --publish-tag "\$PLUGIN_PUBLISH_TAG"/);
	assert.match(publishBlock.run, /wait-visible[\s\S]*--requested-at "\$requested_at"/);
	assert.match(publishBlock.run, /--budget-started-at "\$RELEASE_BUDGET_STARTED_AT"/);
	// carrier 核销必须持久推送（旧实现只写 worktree，下一步 reset 就丢了）。
	const carrierBlock = blockByName("Verify carrier arm and persist it (no rebuild, no re-record)", WORKFLOW, "recovery");
	assert.match(carrierBlock.run, /record-verified[\s\S]*--kind carrier/);
	assert.match(carrierBlock.run, /release_meta_push "verified-carrier"/);
	// 每次读账本前都同步权威 ref（最新台账）。
	assert.match(recoveryText, /fetch origin '\+refs\/heads\/release-meta:refs\/remotes\/origin\/release-meta' --no-tags/);
	assert.match(recoveryText, /reset --hard refs\/remotes\/origin\/release-meta/);
});

test("workflow: m8 asserts BUILD vs manifest.app.version/carrier before publish", () => {
	const step = stepByName("Assert BUILD matches packaged manifest and carrier");
	assert.match(step.run, /verify-package/);
	assert.match(step.run, /--plugin-version "\$PLUGIN_VERSION"/);
	assert.match(step.run, /--carrier-version "\$CARRIER_VERSION"/);
	assert.match(step.run, /--build "\$BUILD"/);
	assert.ok(STEPS.indexOf(step) < STEPS.indexOf(stepByName("Record release intent (submitted) in release-meta")),
		"BUILD/manifest 断言必须在写发布意图与发布之前");
	assert.match(GATE, /build-manifest-mismatch/);
	assert.match(GATE, /carrier-version-mismatch/);
	assert.match(GATE, /plugin-version-mismatch/);
});

test("workflow: release-meta helper reuses an existing linked worktree", () => {
	// linked worktree 的 .git 是文件而不是目录；用 -d 会重复 git worktree add，导致第二次
	// 调用（Mark release intent published）以 git exit 128 失败。必须用 -e。
	const step = stepByName("Write release-meta helper functions");
	assert.match(step.run, /\[\[ ! -e "\$RELEASE_META_WT\/\.git" \]\]/);
	assert.doesNotMatch(step.run, /\[\[ ! -d "\$RELEASE_META_WT\/\.git" \]\]/);
});

test("workflow: keeps signed APK, drill, carrier pairing, concurrency and idempotent republish skip", () => {
	assert.match(WORKFLOW_TEXT, /group: npm-publish[\s\S]*?cancel-in-progress: false/);
	assert.match(blockByName("Build signed Android APK").run, /flutter build apk --release --no-pub/);
	assert.match(blockByName("Verify APK signing certificate").run, /verify --print-certs/);
	assert.match(blockByName("Build paired artifacts and run local release drill").run, /package-release\.sh --drill/);
	assert.match(blockByName("Publish carrier").run, /CARRIER_ALREADY_PUBLISHED[\s\S]*?skip republish/);
	assert.match(blockByName("Publish plugin").run, /PLUGIN_ALREADY_PUBLISHED[\s\S]*?skip republish/);
	assert.match(blockByName("Verify published tarball integrity").run, /dist\.integrity/);
	assert.match(WORKFLOW_TEXT, /carrier pluginContentSha256 mismatch/);
});

test("workflow: caches Gradle and runs Node/Flutter tests in parallel", () => {
	const cache = stepByName("Cache Gradle caches");
	assert.equal(cache.uses, "actions/cache@v4");
	assert.match(cache.with.path, /~\/\.gradle\/caches/);
	assert.match(cache.with.path, /~\/\.gradle\/wrapper/);
	assert.match(cache.with.key, /hashFiles\(.*dsh-mobile-app\/android\/.*gradle/);
	assert.match(cache.with["restore-keys"], /gradle-\$\{\{ runner\.os \}\}-v1-/);

	const parallel = stepByName("Run Node and Flutter tests in parallel");
	assert.match(parallel.run, /run_node_tests >"\$node_log" 2>&1 &/);
	assert.match(parallel.run, /wait "\$node_pid"/);
	assert.match(parallel.run, /flutter analyze --no-pub --no-fatal-infos/);
	assert.match(parallel.run, /flutter test --no-pub/);
	assert.match(parallel.run, /test failure \(node=\$\{node_rc\} flutter=\$\{flutter_rc\}\)/);
	assert.doesNotMatch(parallel.run, /GITHUB_ENV/);

	assert.equal(STEPS.some((step) => step.name === "Run Node tests"), false);
	assert.equal(STEPS.some((step) => step.name === "Run Flutter analysis and tests"), false);
});

// #221 R03：可见性等待改为「每制品从请求时刻独立 60 分钟、只读轮询、受总预算约束」。
// 旧实现是固定 90 次 × 10 秒（≈15 分钟），且超时文案与实际语义不一致。
test("workflow: #221 R03 每制品从请求时刻独立只读等待 60 分钟，总预算含构建", () => {
	assert.equal(WORKFLOW.env.RELEASE_ARTIFACT_WAIT_MINUTES, "${{ vars.RELEASE_ARTIFACT_WAIT_MINUTES || 60 }}");
	assert.equal(WORKFLOW.env.RELEASE_TOTAL_BUDGET_MINUTES, "${{ vars.RELEASE_TOTAL_BUDGET_MINUTES || 190 }}");
	// 总预算 190 分钟：job 上限必须留出余量，不能仍是 120。
	assert.equal(WORKFLOW.jobs.publish["timeout-minutes"], "210");

	const budget = blockByName("Record release budget start (build + both visibility waits)");
	assert.match(budget.run, /RELEASE_BUDGET_STARTED_AT=\$\(date -u \+%Y-%m-%dT%H:%M:%SZ\)/);
	assert.match(budget.run, />> "\$GITHUB_ENV"/);

	const cases = [
		{ block: blockByName("Publish carrier"), version: "CARRIER_VERSION", requestedAt: "carrier_requested_at", mark: "carrier visibility timeout" },
		{ block: blockByName("Publish plugin"), version: "PLUGIN_VERSION", requestedAt: "plugin_requested_at", mark: "plugin visibility timeout" },
	];
	for (const { block, version, requestedAt, mark } of cases) {
		const run = block.run;
		// 请求时刻必须在 npm publish 之前取样（等待起点是请求，不是命令返回）。
		const requestedIndex = run.indexOf(`${requestedAt}="$(date -u`);
		// 注释里也会出现 "npm publish" 字样，因此按行首锚定真正的命令。
		const publishIndex = run.search(/^npm publish /m);
		assert.ok(requestedIndex >= 0 && publishIndex > requestedIndex, `${version}: 等待起点必须先于 npm publish`);

		assert.match(run, new RegExp(`wait-visible[\\s\\S]*--version "\\$${version}"`));
		assert.match(run, new RegExp(`--requested-at "\\$${requestedAt}"`));
		assert.match(run, /--wait-minutes "\$RELEASE_ARTIFACT_WAIT_MINUTES"/);
		assert.match(run, /--budget-started-at "\$RELEASE_BUDGET_STARTED_AT"/);
		assert.match(run, /--budget-minutes "\$RELEASE_TOTAL_BUDGET_MINUTES"/);
		// 只读等待：不得再有自带 sleep 的轮询循环，等待块里只有一次 npm publish。
		assert.doesNotMatch(run, /seq 1 90/);
		assert.doesNotMatch(run, /sleep 10/);
		assert.equal((run.match(/^npm publish /gm) ?? []).length, 1, `${version}: 等待不得重发`);
		// unknown/conflict 的发布结果也必须进入只读等待（请求可能已被接受）。
		assert.match(run, /result unknown → read-only wait only, never republish/);
		// 超时：保留 unknown 并阻断。
		assert.match(run, new RegExp(`release_meta_mark unknown "${mark}`));
		assert.match(run, /release-visibility-unknown/);
	}
});

// ── #232：公网 npm 仅 stable（早门 / 写前坐标门 / recovery 矩阵）──────────────────────

test("workflow: #232 publish 早门在 checkout/build/prepare/台账/发布之前；稳定通过、预发布/畸形拒绝且不写 env", () => {
	const guardName = "Enforce public stable-only publish policy (before checkout)";
	const guard = stepByName(guardName);
	const guardBlock = blockByName(guardName);
	const guardIndex = STEPS.indexOf(guard);
	assert.equal(guard["continue-on-error"], undefined, "早门不得 continue-on-error");
	assert.doesNotMatch(commandLines(guardBlock), /GITHUB_ENV|npm publish|release-gate/, "早门不写 env、不发布、不依赖工具");
	assert.ok(STEPS.slice(0, guardIndex).every((step) => !step.uses), "早门之前不得有 checkout/actions");
	for (const later of [
		"Check out tagged release",
		"Fetch and validate release-meta authority",
		"Decide publish state, build frontier, and dist-tag movements",
		"Build signed Android APK",
		"Arm carrier before publish (write-ahead ledger)",
		"Publish carrier",
		"Record release intent (submitted) in release-meta",
	]) {
		assert.ok(guardIndex < STEPS.indexOf(stepByName(later)), `早门必须早于 ${later}`);
	}
	assert.doesNotMatch(WORKFLOW_TEXT, /continue-on-error:\s*true/, "不得存在 continue-on-error 写旁路");
	assert.doesNotMatch(WORKFLOW_TEXT, /tag-kind-unsupported|origin\/develop|alpha tag reachability|prerelease never moves latest/);

	const stable = runGuardBlock(guardName, { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v3.4.3" });
	assert.equal(stable.status, 0, stable.stderr);
	assert.equal(stable.envText, "", "stable 通过时早门也不写 GITHUB_ENV（预算步骤不在该块）");

	const rejected = [
		[{ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v3.4.3-alpha.1" }, "public-stable-only"],
		[{ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v3.4.3-rc.1" }, "public-stable-only"],
		[{ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v3.4.3-beta.1" }, "public-stable-only"],
		[{ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v3.4.3-preview.1" }, "public-stable-only"],
		[{ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1.2.3.4" }, "tag-version-invalid"],
		[{ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v01.2.3" }, "tag-version-invalid"],
		[{ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1.2.3-" }, "tag-version-invalid"],
		[{ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "1.2.3" }, "tag-version-invalid"],
		[{ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1.2.3+4" }, "tag-version-invalid"],
		[{ GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "main" }, "tag-version-invalid"],
		[{ GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "main" }, "public-stable-only"],
		[{ GITHUB_REF_TYPE: "", GITHUB_REF_NAME: "v3.4.3" }, "public-stable-only"],
	];
	for (const [env, code] of rejected) {
		const result = runGuardBlock(guardName, env);
		assert.notEqual(result.status, 0, JSON.stringify(env));
		assert.match(result.stderr + result.stdout, new RegExp(`::error::${code}`));
		assert.equal(result.envText, "", `${JSON.stringify(env)} 拒绝时不得写 GITHUB_ENV`);
		for (const value of Object.values(env)) {
			if (!/^v?\d/.test(value)) continue; // 只核对 tag 形态输入不回显（"tag"/"branch" 等通用词可出现在说明里）
			assert.equal((result.stderr + result.stdout).includes(value), false, `错误不得回显输入 ${value}`);
		}
	}
	assert.match(guardBlock.run, /public-stable-only/);
	assert.match(guardBlock.run, /tag-version-invalid/);
});

test("workflow: #232 recovery 输入早门矩阵 — stable 全动作 / 历史预发布仅 terminate / 其它拒绝且不写 env", () => {
	const gateName = "Validate recovery dispatch inputs (whitelist, no shell interpolation)";
	const recoverySteps = workflowSteps(WORKFLOW, "recovery");
	const gateIndex = recoverySteps.findIndex((step) => step.name === gateName);
	const planIndex = recoverySteps.findIndex((step) => step.name === "Decide what this dispatch is allowed to do (plan)");
	const planGuardIndex = recoverySteps.findIndex((step) => step.name === "Re-verify recovery plan and public release policy");
	const checkoutIndex = recoverySteps.findIndex((step) => step.name === "Checkout trusted tools (pinned SHA)");
	const evidenceIndex = recoverySteps.findIndex((step) => step.name === "Collect read-only recovery evidence (CI history + artifacts + tag binding)");
	const terminateIndex = recoverySteps.findIndex((step) => step.name === "Terminate tag with evidence (no publish, no dist-tag move)");
	assert.ok(gateIndex >= 0 && gateIndex < checkoutIndex, "输入早门必须在 checkout 前");
	assert.ok(gateIndex < evidenceIndex && evidenceIndex < planIndex && planIndex < planGuardIndex, "plan 后独立复核必须在任何写动作前");
	assert.ok(planGuardIndex < terminateIndex);
	const gateBlock = blockByName(gateName, WORKFLOW, "recovery");
	assert.equal(gateBlock.step["continue-on-error"], undefined);
	assert.doesNotMatch(gateBlock.run, /\$\{\{\s*inputs\./, "不得直接插值 inputs");
	assert.match(gateBlock.run, /RECOVERY_INPUT_TAG=\$IN_TAG/);

	const base = {
		IN_RUN_ID: "42",
		IN_REASON: "maintenance recovery reason",
		IN_OPERATOR: "maintainer",
		ACTOR: "maintainer",
		IN_TOOLS_REF: "a".repeat(40),
		DISPATCH_SHA: "a".repeat(40),
		TRUSTED_TOOLS_REF: "",
	};
	const confirmations = {
		"resume-plugin": "no-extra-manual-publish",
		converge: "converge-tag",
		terminate: "terminate-tag",
	};
	const runInput = (action, tag, overrides = {}) =>
		runGuardBlock(
			gateName,
			{ ...base, IN_ACTION: action, IN_TAG: tag, IN_CONFIRMATION: confirmations[action], ...overrides },
			"recovery",
		);

	// stable：三种动作均进入既有流程。
	for (const action of ["resume-plugin", "converge", "terminate"]) {
		const result = runInput(action, "v3.4.3");
		assert.equal(result.status, 0, `${action} stable: ${result.stderr}`);
		assert.match(result.envText, new RegExp(`^REQUESTED_ACTION=${action}$`, "m"));
		assert.match(result.envText, /^TAG=v3\.4\.3$/m);
		assert.match(result.envText, /^RECOVERY_INPUT_TAG=v3\.4\.3$/m);
		assert.match(result.envText, /^RELEASE_BUDGET_STARTED_AT=/m);
	}

	// 历史公网预发布：仅精确 (alpha|rc).N，且只有 terminate 能过输入早门。
	for (const tag of ["v3.4.3-alpha.1", "v3.4.3-rc.2", "v0.1.0-alpha.0"]) {
		const handled = runInput("terminate", tag);
		assert.equal(handled.status, 0, `${tag} terminate: ${handled.stderr}`);
		assert.match(handled.envText, new RegExp(`^RECOVERY_INPUT_TAG=${tag.replaceAll(".", "\\.")}$`, "m"));
		for (const action of ["resume-plugin", "converge"]) {
			const denied = runInput(action, tag);
			assert.notEqual(denied.status, 0, `${tag} ${action} 必须拒绝`);
			assert.match(outputOf(denied), /::error::public-prerelease-recovery-disabled/);
			assert.equal(denied.envText, "", "拒绝不得写 GITHUB_ENV");
			assert.equal(outputOf(denied).includes(tag), false, "错误不得回显未验证 tag");
		}
	}

	// 其它预发布（beta 等）与畸形 tag：所有动作都按非法输入拒绝。
	const invalidTags = [
		"v3.4.3-beta.1",
		"v3.4.3-preview.1",
		"v3.4.3-alpha",
		"v3.4.3-alpha.01",
		"v3.4.3-alpha.1.2",
		"v3.4.3-beta.1-extra",
		"v3.4.3-",
		"v3.4",
		"3.4.3",
		"v03.4.3",
		"v3.4.3-rc.1+build",
		"v3.4.3-app",
	];
	for (const tag of invalidTags) {
		for (const action of ["resume-plugin", "converge", "terminate"]) {
			const result = runInput(action, tag);
			assert.notEqual(result.status, 0, `${tag}/${action}`);
			assert.match(outputOf(result), /::error::invalid-tag/);
			assert.equal(result.envText, "", "invalid-tag 不得写 GITHUB_ENV");
			assert.equal(outputOf(result).includes(tag), false, "错误不得回显非法 tag");
		}
	}

	// 既有输入校验保持：非法 action、错误确认语、坏 operator/tools_ref/reason。
	assert.match(outputOf(runInput("bogus", "v3.4.3", { IN_CONFIRMATION: "terminate-tag" })), /::error::invalid-action/);
	assert.match(outputOf(runInput("resume-plugin", "v3.4.3", { IN_CONFIRMATION: "wrong" })), /::error::invalid-confirmation/);
	assert.match(outputOf(runInput("terminate", "v3.4.3", { IN_OPERATOR: "bad operator" })), /::error::invalid-operator/);
	assert.match(outputOf(runInput("terminate", "v3.4.3", { ACTOR: "other" })), /::error::operator-mismatch/);
	assert.match(outputOf(runInput("terminate", "v3.4.3", { IN_TOOLS_REF: "b".repeat(40) })), /::error::tools-ref-not-trusted/);
	assert.match(outputOf(runInput("terminate", "v3.4.3", { IN_REASON: "short" })), /::error::invalid-reason/);
	assert.equal(runInput("terminate", "v3.4.3", { IN_CONFIRMATION: "wrong" }).envText, "");
});

test("workflow: #232 recovery-plan 后独立复核计划与原始输入矩阵（伪造计划/预发布 resume 拒绝）", () => {
	const guardName = "Re-verify recovery plan and public release policy";
	const guard = blockByName(guardName, WORKFLOW, "recovery");
	assert.equal(guard.step["continue-on-error"], undefined);
	assert.doesNotMatch(guard.run, /GITHUB_ENV|npm |release-gate|gh /, "计划复核只读、不写 env/不发布");
	const envOf = ({ action, tag, plan = action, inputTag = tag }) => ({
		REQUESTED_ACTION: action,
		RECOVERY_PLAN: plan,
		TAG: tag,
		RECOVERY_INPUT_TAG: inputTag,
	});
	// stable 三动作 plan == requested 通过。
	for (const action of ["resume-plugin", "converge", "terminate"]) {
		const result = runGuardBlock(guardName, envOf({ action, tag: "v3.4.3" }), "recovery");
		assert.equal(result.status, 0, `${action}: ${result.stderr}`);
		assert.equal(result.envText, "");
	}
	// 伪造/偏离计划：plan != requested 或 prepare 前的 TAG 被改。
	for (const env of [
		envOf({ action: "resume-plugin", tag: "v3.4.3", plan: "terminate" }),
		envOf({ action: "converge", tag: "v3.4.3", plan: "resume-plugin" }),
		envOf({ action: "resume-plugin", tag: "v3.4.4", inputTag: "v3.4.3" }),
	]) {
		const result = runGuardBlock(guardName, env, "recovery");
		assert.notEqual(result.status, 0);
		assert.match(outputOf(result), /::error::recovery-plan-mismatch/);
		assert.equal(result.envText, "");
	}
	// 历史预发布：仅 terminate/terminate 通过；伪造 resume/converge 一律拒绝。
	for (const tag of ["v3.4.3-alpha.1", "v3.4.3-rc.2"]) {
		const ok = runGuardBlock(guardName, envOf({ action: "terminate", tag }), "recovery");
		assert.equal(ok.status, 0, ok.stderr);
		for (const action of ["resume-plugin", "converge"]) {
			const denied = runGuardBlock(guardName, envOf({ action, tag }), "recovery");
			assert.notEqual(denied.status, 0);
			assert.match(outputOf(denied), /::error::public-prerelease-recovery-disabled/);
			assert.equal(denied.envText, "");
		}
	}
	// 其它预发布/畸形 tag 即使计划为 terminate 也拒绝。
	for (const tag of ["v3.4.3-beta.1", "v3.4.3-", "v3.4.3-alpha.01", "v03.4.3", "v3.4.3-app"]) {
		const result = runGuardBlock(guardName, envOf({ action: "terminate", tag }), "recovery");
		assert.notEqual(result.status, 0);
		assert.match(outputOf(result), /::error::invalid-tag/);
	}
});

test("workflow: #232 写前第二道门 — publish/resume/repair prepare 后坐标复核拒绝伪造输出", () => {
	const publishGuardName = "Re-verify public release coordinates after prepare";
	const publishGuard = blockByName(publishGuardName);
	assert.equal(publishGuard.step["continue-on-error"], undefined);
	assert.doesNotMatch(commandLines(publishGuard), /GITHUB_ENV|npm |release-gate/, "坐标复核只读、不写 env");
	const basePublish = {
		GITHUB_REF_TYPE: "tag",
		GITHUB_REF_NAME: "v3.4.3",
		TAG: "v3.4.3",
		TAG_KIND: "stable",
		PLUGIN_TAG: "latest",
		PLUGIN_VERSION: "3.4.3",
		BUILD: "84",
		APP_VERSION: "3.4.3+84",
		CARRIER_VERSION: "3.4.3-app",
		PLUGIN_PUBLISH_TAG: "release-staging",
		PLUGIN_STAGING_TAG: "release-staging",
		CARRIER_PUBLISH_TAG: "app-staging",
	};
	const valid = runGuardBlock(publishGuardName, basePublish);
	assert.equal(valid.status, 0, valid.stderr);
	assert.equal(valid.envText, "");
	const prepareIndex = STEPS.indexOf(stepByName("Decide publish state, build frontier, and dist-tag movements"));
	const guardIndex = STEPS.indexOf(stepByName(publishGuardName));
	assert.ok(prepareIndex < guardIndex, "写前坐标门必须在 release-gate prepare 之后");
	for (const later of [
		"Write release-meta helper functions",
		"Build signed Android APK",
		"Record release intent (submitted) in release-meta",
		"Arm carrier before publish (write-ahead ledger)",
		"Publish carrier",
		"Set and verify channel / app / latest dist-tags",
	]) {
		assert.ok(guardIndex < STEPS.indexOf(stepByName(later)), `写前坐标门必须早于 ${later}`);
	}
	const forgedPublish = [
		{ TAG: "v3.4.4" },
		{ TAG_KIND: "alpha" },
		{ PLUGIN_TAG: "alpha" },
		{ PLUGIN_TAG: "rc" },
		{ PLUGIN_VERSION: "3.4.4" },
		{ BUILD: "abc" },
		{ APP_VERSION: "3.4.3+83" },
		{ CARRIER_VERSION: "3.4.3-app-extra" },
		{ PLUGIN_PUBLISH_TAG: "latest" },
		{ PLUGIN_STAGING_TAG: "app-staging" },
		{ CARRIER_PUBLISH_TAG: "latest" },
		{ GITHUB_REF_NAME: "v3.4.3-alpha.1" },
		{ GITHUB_REF_NAME: "v3.4.4" },
		{ GITHUB_REF_TYPE: "branch" },
	];
	for (const mutation of forgedPublish) {
		const result = runGuardBlock(publishGuardName, { ...basePublish, ...mutation });
		assert.notEqual(result.status, 0, JSON.stringify(mutation));
		assert.match(outputOf(result), /::error::public-release-coordinate-mismatch/);
		assert.equal(result.envText, "");
	}

	const recoveryBase = {
		RECOVERY_INPUT_TAG: "v3.4.3",
		TAG: "v3.4.3",
		TAG_KIND: "stable",
		PLUGIN_TAG: "latest",
		PLUGIN_VERSION: "3.4.3",
		BUILD: "84",
		APP_VERSION: "3.4.3+84",
		CARRIER_VERSION: "3.4.3-app",
		PLUGIN_PUBLISH_TAG: "release-staging",
		PLUGIN_STAGING_TAG: "release-staging",
		CARRIER_PUBLISH_TAG: "app-staging",
	};
	for (const [guardName, mode, afterPrepare, beforeStep] of [
		["Re-verify public release coordinates after resume prepare", "resume-plugin", "Decide publish state (resume mode, latest ledger only)", "Arm plugin before publish (write-ahead ledger)"],
		["Re-verify public release coordinates after repair prepare", "converge", "Prepare repair decisions (fully visible, latest ledger, zero publish)", "Converge channel / app / latest (forward-only, never publish)"],
	]) {
		const recoverySteps = workflowSteps(WORKFLOW, "recovery");
		const indexOf = (name) => recoverySteps.findIndex((step) => step.name === name);
		assert.ok(indexOf(afterPrepare) < indexOf(guardName) && indexOf(guardName) < indexOf(beforeStep), `${guardName} 必须在 prepare 之后、写/移动之前`);
		const guard = blockByName(guardName, WORKFLOW, "recovery");
		assert.equal(guard.step.if, `\${{ env.RECOVERY_PLAN == '${mode}' }}`);
		assert.equal(guard.step["continue-on-error"], undefined);
		const ok = runGuardBlock(guardName, recoveryBase, "recovery");
		assert.equal(ok.status, 0, ok.stderr);
		assert.equal(ok.envText, "");
		for (const mutation of [
			{ TAG_KIND: "alpha" },
			{ PLUGIN_TAG: "rc" },
			{ TAG: "v3.4.4" },
			{ RECOVERY_INPUT_TAG: "v3.4.3-alpha.1" },
			{ APP_VERSION: "3.4.3+85" },
			{ BUILD: "x" },
			{ CARRIER_VERSION: "3.4.3-app-x" },
			{ PLUGIN_PUBLISH_TAG: "latest" },
			{ CARRIER_PUBLISH_TAG: "latest" },
		]) {
			const result = runGuardBlock(guardName, { ...recoveryBase, ...mutation }, "recovery");
			assert.notEqual(result.status, 0, `${guardName} ${JSON.stringify(mutation)}`);
			assert.match(outputOf(result), /::error::public-release-coordinate-mismatch/);
			assert.equal(result.envText, "");
		}
	}
});

test("workflow: #232 stable identity fixture — same core package/alias/pubspec passes; mismatch rejected", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wf-identity-"));
	try {
		fs.mkdirSync(path.join(dir, "tools", "release", "lib"), { recursive: true });
		fs.mkdirSync(path.join(dir, "dsh-mobile-app", "tools", "lib"), { recursive: true });
		fs.copyFileSync(path.join(ROOT, "tools", "release", "lib", "release-policy.mjs"), path.join(dir, "tools", "release", "lib", "release-policy.mjs"));
		fs.copyFileSync(path.join(ROOT, "dsh-mobile-app", "tools", "lib", "release-checks.mjs"), path.join(dir, "dsh-mobile-app", "tools", "lib", "release-checks.mjs"));
		const writeFixture = ({ version = "3.4.3", appVersion = "3.4.3+84", alias = "npm:@marktrue/dsh-mobile-remote@3.4.3-app" } = {}) => {
			fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
				name: "@marktrue/dsh-mobile-remote",
				version,
				optionalDependencies: { "@marktrue/dsh-mobile-remote-app": alias },
			}, null, 2));
			fs.writeFileSync(path.join(dir, "dsh-mobile-app", "pubspec.yaml"), `name: dsh_mobile_app\nversion: ${appVersion}\n`);
		};
		const block = blockByName("Validate tag and version pairing");
		const runValidate = (env = {}) => {
			const githubEnv = path.join(dir, "github-env");
			try {
				const result = spawnSync("bash", ["-c", block.run], {
					cwd: dir,
					env: {
						PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
						HOME: dir,
						TMPDIR: dir,
						GITHUB_ENV: githubEnv,
						GITHUB_REF_NAME: "v3.4.3",
						PLUGIN_VERSION: "3.4.3",
						...env,
					},
					encoding: "utf8",
				});
				return {
					status: result.status,
					stdout: result.stdout ?? "",
					stderr: result.stderr ?? "",
					envText: fs.existsSync(githubEnv) ? fs.readFileSync(githubEnv, "utf8") : "",
				};
			} finally {
				fs.rmSync(githubEnv, { force: true });
			}
		};

		writeFixture();
		const ok = runValidate();
		assert.equal(ok.status, 0, ok.stderr);
		assert.match(ok.envText, /^APP_VERSION=3\.4\.3\+84$/m);
		assert.match(ok.envText, /^BUILD=84$/m);

		// 预发布/畸形 tag 在身份校验层面同样拒绝（早门之外的第二层），且不写 APP_VERSION/BUILD。
		for (const [tag, code] of [
			["v3.4.3-alpha.1", "public-stable-only"],
			["v3.4.3-rc.1", "public-stable-only"],
			["v3.4.3-beta.1", "public-stable-only"],
			["v3.4", "tag-version-invalid"],
			["v03.4.3", "tag-version-invalid"],
		]) {
			const result = runValidate({ GITHUB_REF_NAME: tag });
			assert.notEqual(result.status, 0, tag);
			assert.match(outputOf(result), new RegExp(`::error::${code}`));
			assert.equal(result.envText, "", `${tag} 不得写 GITHUB_ENV`);
		}

		writeFixture({ version: "3.4.4" });
		const versionMismatch = runValidate();
		assert.notEqual(versionMismatch.status, 0);
		assert.match(outputOf(versionMismatch), /::error::tag-version-mismatch/);
		assert.equal(versionMismatch.envText, "");

		writeFixture({ appVersion: "3.4.4+84" });
		const coreMismatch = runValidate();
		assert.notEqual(coreMismatch.status, 0);
		assert.match(outputOf(coreMismatch), /::error::app-core-mismatch/);
		assert.equal(coreMismatch.envText, "");

		writeFixture({ alias: "npm:@marktrue/dsh-mobile-remote@3.4.4-app" });
		const aliasMismatch = runValidate();
		assert.notEqual(aliasMismatch.status, 0);
		assert.match(outputOf(aliasMismatch), /::error::exact-carrier-alias-check-failed/);
		assert.equal(aliasMismatch.envText, "");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("workflow: #232 stable ancestry fixture — reachable passes; missing branch/unreachable/wrong core rejected", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wf-ancestry-"));
	const gitEnv = {
		PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		HOME: root,
		TMPDIR: root,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "test",
		GIT_AUTHOR_EMAIL: "test@example.invalid",
		GIT_COMMITTER_NAME: "test",
		GIT_COMMITTER_EMAIL: "test@example.invalid",
	};
	const git = (cwd, args) => {
		const result = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
		assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
		return (result.stdout ?? "").trim();
	};
	try {
		const bare = path.join(root, "origin.git");
		const work = path.join(root, "work");
		fs.mkdirSync(bare);
		fs.mkdirSync(work);
		git(bare, ["init", "--bare", "-q"]);
		git(work, ["init", "-q", "-b", "main"]);
		git(work, ["remote", "add", "origin", bare]);
		const commit = (version) => {
			fs.writeFileSync(path.join(work, "package.json"), JSON.stringify({ name: "@marktrue/dsh-mobile-remote", version }));
			git(work, ["add", "package.json"]);
			git(work, ["commit", "-q", "--allow-empty", "-m", `fixture ${version}`]);
			return git(work, ["rev-parse", "HEAD"]);
		};
		const base = commit("3.4.3");
		git(work, ["branch", "release/v3.4.3", base]);
		const unreachable = commit("3.4.3");
		git(work, ["checkout", "-q", "-b", "release/v3.4.4", base]);
		const wrongCoreCommit = commit("3.4.5");
		git(work, ["push", "-q", "origin", "release/v3.4.3", "release/v3.4.4"]);
		git(work, ["checkout", "-q", "main"]);
		git(work, ["branch", "-f", "release/v3.4.3", base]);
		git(work, ["push", "-q", "-f", "origin", "release/v3.4.3"]);

		const block = blockByName("Enforce tag ancestry (stable → release/vX.Y.Z)");
		const runAncestry = ({ sha = base, core = "3.4.3", tagKind = "stable" }) => {
			const result = spawnSync("bash", ["-c", block.run], {
				cwd: work,
				env: { ...gitEnv, GITHUB_SHA: sha, CORE_VERSION: core, TAG_KIND: tagKind },
				encoding: "utf8",
			});
			return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
		};
		const ok = runAncestry({});
		assert.equal(ok.status, 0, ok.stderr);
		assert.match(ok.stdout, /stable tag reachability OK/);

		const missing = runAncestry({ core: "3.4.9" });
		assert.notEqual(missing.status, 0);
		assert.match(outputOf(missing), /::error::release-branch-missing/);

		const unreachableResult = runAncestry({ sha: unreachable });
		assert.notEqual(unreachableResult.status, 0);
		assert.match(outputOf(unreachableResult), /::error::branch-ancestry-mismatch/);

		const wrongCore = runAncestry({ sha: wrongCoreCommit, core: "3.4.4" });
		assert.notEqual(wrongCore.status, 0);
		assert.match(outputOf(wrongCore), /::error::release-branch-core-mismatch/);

		const nonStable = runAncestry({ tagKind: "alpha" });
		assert.notEqual(nonStable.status, 0);
		assert.match(outputOf(nonStable), /::error::public-stable-only/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
