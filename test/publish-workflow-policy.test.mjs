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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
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
const GATE = fs.readFileSync(path.join(ROOT, "tools", "release-gate.mjs"), "utf8");
const POLICY = fs.readFileSync(path.join(ROOT, "tools", "lib", "release-policy.mjs"), "utf8");

function stepByName(name) {
	const step = STEPS.find((candidate) => candidate.name === name);
	assert.ok(step, `workflow 缺少步骤 ${name}`);
	return step;
}

function blockByName(name) {
	const block = BLOCKS.find((candidate) => candidate.name === name);
	assert.ok(block, `workflow 缺少 run 块 ${name}`);
	return block;
}

test("workflow: YAML parses and keeps required triggers/permissions/concurrency", () => {
	assert.equal(WORKFLOW.name, "Publish npm release");
	assert.deepEqual(WORKFLOW.on.push, { tags: ["v*"] });
	assert.deepEqual(Object.keys(WORKFLOW.on).sort(), ["push", "workflow_dispatch"]);
	const dispatchInputs = WORKFLOW.on.workflow_dispatch.inputs;
	assert.equal(dispatchInputs.tag.required, "false", "dry_run 可留空 tag 由源码派生");
	assert.equal(dispatchInputs.dry_run.default, "false");
	assert.equal(dispatchInputs.dry_run.type, "boolean");
	assert.equal(dispatchInputs.resume_unknown.default, "false", "issue #219：恢复入口默认关闭");
	assert.equal(dispatchInputs.resume_unknown.type, "boolean");
	assert.equal(dispatchInputs.resume_reason.required, "false");
	assert.equal(dispatchInputs.tools_ref.required, "false");
	assert.deepEqual(WORKFLOW.permissions, { contents: "write", "id-token": "write" });
	assert.equal(WORKFLOW.concurrency.group, "npm-publish");
	assert.equal(WORKFLOW.concurrency["cancel-in-progress"], "false");
	assert.ok(STEPS.length >= 25, `步骤数量异常: ${STEPS.length}`);
	const names = STEPS.map((step) => step.name);
	assert.equal(new Set(names).size, names.length, "步骤名不得重复");
	for (const step of STEPS) assert.ok(step.name, "每个步骤必须有 name");
	assert.deepEqual(Object.keys(WORKFLOW.jobs ?? {}), ["publish"]);
});

test("workflow: B1 regression — no run block references GITHUB_ENV keys written in the same block", () => {
	for (const block of BLOCKS) {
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
	const bashFailures = checkRunBlocksBashSyntax(BLOCKS);
	assert.deepEqual(bashFailures, [], `bash -n 失败: ${JSON.stringify(bashFailures)}`);
	const nodeFailures = checkNodeSnippetsSyntax(BLOCKS);
	assert.deepEqual(nodeFailures, [], `node --check 失败: ${JSON.stringify(nodeFailures)}`);
	assert.ok(nodeSnippets(blockByName("Validate tag and version pairing").run).length > 0);
});

test("workflow: tag identity and ancestry — alpha reachable from origin/develop; rc/stable from release/v<core>", () => {
	const ancestry = blockByName("Enforce tag ancestry (alpha → develop, rc/stable → release/vX.Y.Z)").run;
	// workflow_dispatch 的 GITHUB_SHA 是触发分支的提交，不是输入 tag 的提交：用签出后的 HEAD。
	assert.match(ancestry, /release_sha="\$\(git rev-parse HEAD\)"/);
	assert.match(ancestry, /merge-base --is-ancestor "\$release_sha" refs\/remotes\/origin\/develop/);
	assert.match(ancestry, /branch="release\/v\$\{CORE_VERSION\}"/);
	assert.match(ancestry, /merge-base --is-ancestor "\$release_sha" "refs\/remotes\/origin\/\$\{branch\}"/);
	assert.match(ancestry, /release-branch-core-mismatch/);
	assert.match(ancestry, /alpha tag reachability OK/);
	assert.doesNotMatch(WORKFLOW_TEXT, /branch -r --contains/, "不得用 contains 推断来源分支语义");

	// n5：PACKAGE_NAME 从 package.json 派生（不再硬编码在 workflow env）。
	assert.equal(WORKFLOW.env.PACKAGE_NAME, undefined, "PACKAGE_NAME 不得硬编码");
	const resolve = blockByName("Resolve release tag kind and version").run;
	assert.match(resolve, /readFileSync\("\.\/package\.json", "utf8"\)/);
	assert.match(resolve, /`PACKAGE_NAME=\$\{pkg\.name\}`/);
	assert.match(blockByName("Validate tag and version pairing").run, /exactCarrierAliasChecks/);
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
	assert.match(prepare.run, /node "\$TOOLS_ROOT\/tools\/release-gate\.mjs" prepare/);
	assert.match(prepare.run, /--github-env "\$GITHUB_ENV"/);
	assert.equal(stepByName("Fully-published rerun read-only verification").if, "${{ env.STATE == 'fully-published' && env.RECOVERY != '1' && env.DRY_RUN != '1' }}");
	const readonlyRun = blockByName("Fully-published rerun read-only verification").run;
	assert.match(readonlyRun, /verify-readonly/);
	assert.match(readonlyRun, /no publish, no dist-tag changes/);
	const readonlyIndex = STEPS.indexOf(stepByName("Fully-published rerun read-only verification"));
	const buildIndex = STEPS.indexOf(stepByName("Build signed Android APK"));
	assert.ok(readonlyIndex < buildIndex, "只读成功路径必须先于重构建步骤");

	// 真正会写 registry 的步骤：fully-visible（含恢复模式）一律不发布。
	for (const name of ["Publish carrier", "Publish plugin"]) {
		assert.equal(stepByName(name).if, "${{ env.STATE != 'fully-published' }}", `${name} 不得在 fully-visible 时执行`);
	}
	// 构建/校验/收口步骤在「未完成会话」恢复时也要执行（不发布，只补标签与台账）。
	for (const name of [
		"Set and verify channel / app / latest dist-tags",
		"Assert BUILD matches packaged manifest and carrier",
		"Verify published tarball integrity",
		"Mark release intent published",
	]) {
		assert.equal(stepByName(name).if, "${{ env.STATE != 'fully-published' || env.RECOVERY == '1' || env.DRY_RUN == '1' }}", `${name} 必须支持恢复/dry-run`);
	}
	assert.match(
		stepByName("Record release intent (submitted) in release-meta").if,
		/DRY_RUN == '1' && env\.STATE == 'fully-published'/,
		"dry-run fully-published 不重写临时台账",
	);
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
	// issue #219 P1-1：carrier 一律以 app-staging 暂存，app 只在插件成功后的 dist-tag 步骤前移。
	assert.match(GATE, /CARRIER_PUBLISH_TAG: "app-staging"/);
	assert.doesNotMatch(carrier, /npm dist-tag add "\$PACKAGE_NAME@\$CARRIER_VERSION" app/, "carrier 发布步骤不得前移 app");
	assert.match(GATE, /appDistTagDecision/);
	const tags = blockByName("Set and verify channel / app / latest dist-tags").run;
	assert.match(tags, /if \[\[ "\$APP_DECISION" == "move" \]\]; then[\s\S]*?npm dist-tag add "\$PACKAGE_NAME@\$CARRIER_VERSION" app/);
	assert.match(tags, /app dist-tag stays at newer\/equal carrier/);
	assert.match(tags, /--app-decision "\$APP_DECISION"/);
	assert.match(tags, /--app-before/);
});

test("workflow: alpha/rc channel anti-rollback — candidate vs channel, staging when not newer", () => {
	const tags = blockByName("Set and verify channel / app / latest dist-tags").run;
	assert.match(tags, /case "\$\{CHANNEL_DECISION:-move\}" in/);
	assert.match(tags, /keep\)[\s\S]*?echo "channel \$PLUGIN_TAG already at candidate/);
	assert.match(tags, /staging\)[\s\S]*?echo "::warning::channel \$PLUGIN_TAG=\$\{CHANNEL_CURRENT:-<unset>\} is newer/);
	assert.match(tags, /the channel is NOT moved \(anti-rollback\)/);
	assert.match(tags, /--channel-decision "\$\{CHANNEL_DECISION:-move\}"/);
	assert.match(tags, /--channel-before "\$\{CHANNEL_CURRENT:-\}"/);
	assert.match(GATE, /channelDistTagDecision/);
	assert.match(GATE, /PLUGIN_PUBLISH_TAG: stableKeep \|\| channelStaging \? stagingTag : result\.pluginTag/);
	assert.match(blockByName("Publish plugin").run, /--tag "\$PLUGIN_PUBLISH_TAG"/);
	// n2：旧的 dead latest echo 已移除；staging 分支绝不移动 channel。
	assert.doesNotMatch(tags, /latest dist-tag is prerelease\/bootstrap state/);
});

test("workflow: latest only advances for stable; prerelease publishes never move it", () => {
	const tags = blockByName("Set and verify channel / app / latest dist-tags").run;
	assert.match(tags, /if \[\[ "\$TAG_KIND" == "stable" \]\]; then[\s\S]*?if \[\[ "\$LATEST_DECISION" == "move" \]\]; then[\s\S]*?npm dist-tag add "\$PACKAGE_NAME@\$PLUGIN_VERSION" latest/);
	assert.match(tags, /latest dist-tag stays at newer\/equal version/);
	assert.match(tags, /prerelease never moves latest/);
	assert.match(tags, /--latest-decision "\$LATEST_DECISION"/);
	assert.match(GATE, /PLUGIN_PUBLISH_TAG: stableKeep/);
	assert.doesNotMatch(WORKFLOW_TEXT, /--tag latest[\s\\]/);
});

test("workflow: release intent before publish; unknown blocks; m7 leftover-intent recovery is reported", () => {
	const intentIndex = STEPS.indexOf(stepByName("Record release intent (submitted) in release-meta"));
	const carrierIndex = STEPS.indexOf(stepByName("Publish carrier"));
	assert.ok(intentIndex < carrierIndex, "发布意图必须在 npm publish 之前写入 release-meta");
	const intent = blockByName("Record release intent (submitted) in release-meta").run;
	assert.match(intent, /record-intent[\s\S]*?--tag "\$TAG"[\s\S]*?--integrity "\$integrity"[\s\S]*?--resume/);
	assert.match(WORKFLOW_TEXT, /release-visibility-(pending|staged|never-accepted|evidence-insufficient)/);
	assert.match(WORKFLOW_TEXT, /release_meta_mark unknown/);
	assert.match(WORKFLOW_TEXT, /不重发、不删 tag/);
	assert.match(WORKFLOW_TEXT, /E409[\s\S]*?polling visibility without republishing/);
	assert.match(WORKFLOW_TEXT, /--tag "\$TAG" --status published --note "dist-tags verified"/);
	assert.match(WORKFLOW_TEXT, /--integrity "\$remote_integrity"/);
	assert.match(WORKFLOW_TEXT, /release-meta-write-token-missing/);
	// m7：fully-published 重跑必须检测/报告残留 submitted 意图，并给出精确人工恢复指引。
	const readonly = blockByName("Fully-published rerun read-only verification").run;
	assert.match(readonly, /LEFTOVER_INTENT_STATUS/);
	assert.match(readonly, /leftover-intent/);
	assert.match(readonly, /mark-intent --status published/);
	assert.match(readonly, /docs\/10-release\.md §10\.3/);
	assert.match(GATE, /leftoverIntent/);
	assert.match(GATE, /LEFTOVER_INTENT_STATUS/);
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

// ── issue #219：发布流水线缺陷修复的契约 ───────────────────────────────────────────────

test("workflow #219: long exponential visibility window with time-based tri-state (P0-1)", () => {
	const helpers = stepByName("Write registry visibility polling helpers");
	assert.equal(helpers.if, "${{ env.STATE != 'fully-published' || env.RECOVERY == '1' || env.DRY_RUN == '1' }}");
	const run = helpers.run;
	// 45–60 分钟窗口（默认 3300s = 55 分钟）+ 指数退避；不再是固定 90×10s=15 分钟。
	assert.match(run, /VISIBILITY_WINDOW_SECONDS:-3300/);
	assert.match(run, /delay=15 max_delay=300/);
	assert.match(run, /delay=\$\(\(delay \* 2\)\)/);
	assert.doesNotMatch(WORKFLOW_TEXT, /seq 1 90/);
	assert.doesNotMatch(WORKFLOW_TEXT, /not visible after 15 minutes/);
	// 读 npm view <pkg> time 区分「从未接受 / 接受未可见 / staged」。
	assert.match(run, /npm view "\$pkg" time --json/);
	assert.match(run, /accepted-not-visible/);
	assert.match(run, /release-visibility-pending/);
	assert.match(run, /release-visibility-staged/);
	assert.match(run, /release-visibility-never-accepted/);
	assert.match(run, /finished|finish_publish_wait/);
	for (const name of ["Publish carrier", "Publish plugin"]) {
		const block = blockByName(name).run;
		assert.match(block, /source "\$RUNNER_TEMP\/visibility-helpers\.sh"/, `${name} 必须使用统一可见性轮询`);
		assert.match(block, /finish_publish_wait "\$PACKAGE_NAME"/, `${name} 必须走 finish_publish_wait`);
	}
});

test("workflow #219: carrier-published half state, app timing, resume gate, sanitized logs (P0-2/P1-1/P1-2/P2-1)", () => {
	// P0-2：carrier 可见后写半发布状态，插件成功后由最后一步写 published。
	const carrier = blockByName("Publish carrier").run;
	assert.match(carrier, /release_meta_mark carrier-published/);
	assert.match(carrier, /release_meta_intent_status/);
	assert.match(WORKFLOW_TEXT, /release_meta_intent_status\(\)/);
	assert.match(blockByName("Mark release intent published").run, /--status published/);
	assert.match(POLICY, /"carrier-published"/);
	assert.match(POLICY, /INTENT_STATUS_TRANSITIONS/);

	// P1-1：插件步骤先于 dist-tag 步骤；app 只在插件成功后前移。
	const pluginIndex = STEPS.indexOf(stepByName("Publish plugin"));
	const tagIndex = STEPS.indexOf(stepByName("Set and verify channel / app / latest dist-tags"));
	assert.ok(pluginIndex < tagIndex, "app/channel/latest 必须晚于插件发布");
	assert.match(blockByName("Set and verify channel / app / latest dist-tags").run, /npm dist-tag add "\$PACKAGE_NAME@\$CARRIER_VERSION" app/);
	assert.match(GATE, /CARRIER_PUBLISH_TAG: "app-staging"/);

	// P1-2：dispatch 恢复入口默认 false + 必填理由 + prepare --resume-unknown。
	const resolve = blockByName("Resolve release tag kind and version").run;
	assert.match(resolve, /resume_unknown="false"/);
	assert.match(resolve, /release-resume-reason-required/);
	assert.match(resolve, /INPUT_RESUME_UNKNOWN/);
	const prepare = blockByName("Decide publish state, build frontier, and dist-tag movements").run;
	assert.match(prepare, /--resume-unknown --resume-reason/);
	assert.match(GATE, /release-resume-reason-required/);
	assert.match(GATE, /resumeUnknown/);

	// P2-1：失败/unknown 输出脱敏 tail，并上传脱敏 artifact。
	const helpers = blockByName("Write registry visibility polling helpers").run;
	assert.match(helpers, /sanitize_publish_log/);
	assert.match(helpers, /_authToken/);
	assert.match(helpers, /x-access-token/);
	assert.match(helpers, /emit_publish_log_tail/);
	assert.match(carrier, /emit_publish_log_tail "\$publish_log" carrier/);
	assert.match(blockByName("Publish plugin").run, /emit_publish_log_tail "\$publish_log" plugin/);
	const upload = stepByName("Upload sanitized npm publish logs");
	assert.equal(upload.if, "failure()");
	assert.equal(upload.uses, "actions/upload-artifact@v4");
	assert.match(upload.with.path, /publish-logs/);
});

test("workflow #219: late recheck script exists and is documented (P2-2)", () => {
	const recheckPath = path.join(ROOT, "tools", "recheck-release-intent.mjs");
	assert.ok(fs.existsSync(recheckPath), "缺少 tools/recheck-release-intent.mjs");
	const recheck = fs.readFileSync(recheckPath, "utf8");
	assert.match(recheck, /reconcileUnknownReleaseIntent/);
	assert.match(recheck, /versionTimes/);
	assert.match(recheck, /--write/);
	const docs = fs.readFileSync(path.join(ROOT, "docs", "10-release.md"), "utf8");
	assert.match(docs, /recheck-release-intent\.mjs/);
	assert.match(docs, /carrier-published/);
	assert.match(docs, /resume_unknown/);
	assert.match(docs, /app-staging/);
	assert.match(docs, /VISIBILITY_WINDOW_SECONDS|45–60 分钟/);
});

// ── issue #219 复审：五个 P1 的 workflow 契约 ────────────────────────────────────────

test("workflow #219 P1: trusted tooling is separated from the tagged source checkout", () => {
	const trusted = stepByName("Check out trusted release tooling");
	assert.equal(trusted.if, "${{ github.event_name == 'workflow_dispatch' }}");
	assert.equal(trusted.with.path, ".trusted-tools");
	assert.match(trusted.with.ref, /inputs\.tools_ref \|\| github\.event\.repository\.default_branch/);
	const resolve = blockByName("Resolve release tag kind and version").run;
	assert.match(resolve, /tools_root="\$GITHUB_WORKSPACE\/\.trusted-tools"/);
	assert.match(resolve, /source_root="\$GITHUB_WORKSPACE"/);
	assert.match(resolve, /trusted-tools-stale/);
	assert.match(resolve, /--resume-unknown/);
	assert.match(resolve, /verify-release-identity/);
	// 所有 release-gate 调用都走受信路径；源码通过 --root 显式传入。
	assert.doesNotMatch(WORKFLOW_TEXT, /node tools\/release-gate\.mjs/);
	const commands = [...WORKFLOW_TEXT.matchAll(/node "\$TOOLS_ROOT\/tools\/release-gate\.mjs"\s+([a-z-]+)/g)].map((match) => match[1]);
	assert.deepEqual(
		[...new Set(commands)].sort(),
		["mark-intent", "prepare", "record-intent", "verify-package", "verify-readonly", "verify-release-identity", "verify-tags"],
	);
	assert.match(blockByName("Decide publish state, build frontier, and dist-tag movements").run, /--root "\$SOURCE_ROOT"/);
	assert.match(blockByName("Assert BUILD matches packaged manifest and carrier").run, /--root "\$SOURCE_ROOT"/);
	assert.match(blockByName("Set and verify channel / app / latest dist-tags").run, /--root "\$SOURCE_ROOT"/);
	const helper = blockByName("Write release-meta helper functions").run;
	assert.match(helper, /identity_args=\([\s\S]*?--root "\$SOURCE_ROOT"[\s\S]*?\)/);
	assert.match(helper, /node "\$TOOLS_ROOT\/tools\/release-gate\.mjs" verify-release-identity "\$\{identity_args\[@\]\}"/);
	assert.match(helper, /--require-plugin/);
});

test("workflow #219 P1: existing carrier identity is verified before plugin publish and dist-tag moves", () => {
	const indexOf = (name) => STEPS.indexOf(stepByName(name));
	assert.ok(indexOf("Verify existing release identity before any publish") < indexOf("Record release intent (submitted) in release-meta"));
	assert.ok(indexOf("Verify existing release identity before any publish") < indexOf("Publish plugin"));
	assert.ok(indexOf("Verify freshly published carrier identity before plugin") > indexOf("Publish carrier"));
	assert.ok(indexOf("Verify freshly published carrier identity before plugin") < indexOf("Publish plugin"));
	assert.ok(indexOf("Verify freshly published carrier identity before plugin") < indexOf("Set and verify channel / app / latest dist-tags"));

	assert.match(stepByName("Verify existing release identity before any publish").if, /CARRIER_ALREADY_PUBLISHED == '1'/);
	assert.match(stepByName("Verify existing release identity before any publish").if, /RECOVERY == '1'/);
	assert.match(blockByName("Verify existing release identity before any publish").run, /release_meta_verify_release_identity "\$\{RECOVERY:-0\}"/);
	assert.match(stepByName("Verify freshly published carrier identity before plugin").if, /CARRIER_ALREADY_PUBLISHED != '1'/);
	assert.match(GATE, /carrier-app-version-mismatch/);
	assert.match(GATE, /carrier-plugin-content-mismatch/);
	assert.match(GATE, /carrier-integrity-mismatch/);
	// prepare 阶段提前做 appVersion + 台账 integrity 校验。
	assert.match(GATE, /carrier-app-version-mismatch[\s\S]*?partialOwnCarrierBuild/);
});

test("workflow #219 P1: publish attempt marker precedes npm publish; interruptions block auto-resume", () => {
	const carrier = blockByName("Publish carrier").run;
	const plugin = blockByName("Publish plugin").run;
	for (const [block, label] of [[carrier, "carrier"], [plugin, "plugin"]]) {
		const markerIndex = block.indexOf(`release_meta_mark publishing "publish attempt: ${label}`);
		const publishIndex = block.indexOf(`npm publish "${label === "carrier" ? "$carrier_file" : "$plugin_file"}"`);
		assert.ok(markerIndex >= 0, `${label} 缺少 publishing attempt 标记`);
		assert.ok(publishIndex > markerIndex, `${label} attempt 标记必须在 npm publish 之前`);
		assert.match(block, new RegExp(`release_meta_mark publishing "publish attempt: ${label}[^"]*" ${label}`), `${label} attempt 必须记录产物阶段`);
	}
	assert.match(carrier, /release_meta_mark submitted "carrier publish rejected before acceptance/);
	assert.match(plugin, /release_meta_mark carrier-published "plugin publish rejected before acceptance/);
	assert.match(POLICY, /"publishing"/);
	assert.match(POLICY, /release-intent-publishing/);
	assert.match(POLICY, /publishing: Object\.freeze\(\["submitted"/);
	// carrier 可见不得抹掉 plugin attempt：只有 phase=carrier 才允许降级。
	assert.match(carrier, /current_phase="\$\(release_meta_intent_phase\)"/);
	assert.match(carrier, /release-intent-phase-unresolved/);
	assert.match(carrier, /if \[\[ "\$current_phase" == "carrier" \]\]/);
});

test("workflow #219 P1: fully-visible unfinished sessions recover dist-tags without republishing", () => {
	assert.equal(stepByName("Publish carrier").if, "${{ env.STATE != 'fully-published' }}");
	assert.equal(stepByName("Publish plugin").if, "${{ env.STATE != 'fully-published' }}");
	assert.equal(stepByName("Fully-published rerun read-only verification").if, "${{ env.STATE == 'fully-published' && env.RECOVERY != '1' && env.DRY_RUN != '1' }}");
	const distTags = blockByName("Set and verify channel / app / latest dist-tags").run;
	assert.match(distTags, /\[\[ "\$\{RECOVERY:-0\}" == "1" \]\] && verify_args\+=\(--recovery\)/);
	assert.match(POLICY, /recovery = false/);
	assert.match(POLICY, /state === PUBLISH_STATES\.FULLY_PUBLISHED && !recovery/);
	assert.match(GATE, /unfinishedSession/);
	assert.match(GATE, /RECOVERY: result\.unfinishedSession \? "1" : "0"/);
	assert.match(GATE, /needsRecovery/);
});

test("workflow #219 P1: Resolve writes absolute TOOLS_ROOT/SOURCE_ROOT to GITHUB_ENV (push + dispatch)", (t) => {
	const resolveRun = blockByName("Resolve release tag kind and version").run;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-resolve-env-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const workspace = path.join(dir, "workspace");
	const copyInto = (root, relative) => {
		const target = path.join(root, relative);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(path.join(ROOT, relative), target);
	};
	copyInto(workspace, "tools/lib/release-policy.mjs");
	copyInto(workspace, "dsh-mobile-app/tools/lib/release-checks.mjs");
	fs.writeFileSync(path.join(workspace, "package.json"), `${JSON.stringify({ name: "@marktrue/dsh-mobile-remote", version: "3.4.1-alpha.3" })}\n`);
	const trusted = path.join(workspace, ".trusted-tools");
	copyInto(trusted, "tools/lib/release-policy.mjs");
	copyInto(trusted, "dsh-mobile-app/tools/lib/release-checks.mjs");
	fs.mkdirSync(path.join(trusted, "tools"), { recursive: true });
	fs.writeFileSync(path.join(trusted, "tools", "release-gate.mjs"), "// --resume-unknown verify-carrier verify-release-identity\n");

	const envFile = path.join(dir, "github-env");
	const runResolve = (env) => spawnSync("bash", ["-c", resolveRun], {
		cwd: workspace,
		encoding: "utf8",
		env: { ...process.env, GITHUB_WORKSPACE: workspace, GITHUB_ENV: envFile, ...env },
	});
	const readEnv = () => Object.fromEntries(
		fs.readFileSync(envFile, "utf8").trim().split("\n").filter(Boolean).map((line) => {
			const index = line.indexOf("=");
			return [line.slice(0, index), line.slice(index + 1)];
		}),
	);
	// 模拟下一步（Validate tag pairing / 所有 shell）：只从 GITHUB_ENV 读取 TOOLS_ROOT/SOURCE_ROOT。
	const downstreamCode = [
		"const toolsRoot = process.env.TOOLS_ROOT;",
		"if (!toolsRoot || !process.env.SOURCE_ROOT) process.exit(3);",
		"const { parseReleaseTag } = await import(toolsRoot + '/tools/lib/release-policy.mjs');",
		"const { pluginPublishTag } = await import(toolsRoot + '/dsh-mobile-app/tools/lib/release-checks.mjs');",
		"if (!parseReleaseTag(process.env.TAG) || !pluginPublishTag(process.env.PLUGIN_VERSION)) process.exit(4);",
	].join("\n");
	const runDownstream = (envMap) => spawnSync(process.execPath, ["--input-type=module", "-e", downstreamCode], {
		cwd: workspace,
		encoding: "utf8",
		env: { ...process.env, ...envMap },
	});

	// push：工具与源码同一棵树。
	fs.writeFileSync(envFile, "");
	const push = runResolve({
		GITHUB_EVENT_NAME: "push",
		GITHUB_REF_TYPE: "tag",
		GITHUB_REF_NAME: "v3.4.1-alpha.3",
		INPUT_TAG: "",
		INPUT_DRY_RUN: "true",
		INPUT_RESUME_UNKNOWN: "false",
		INPUT_RESUME_REASON: "",
	});
	assert.equal(push.status, 0, push.stdout + push.stderr);
	const pushEnv = readEnv();
	assert.equal(pushEnv.TOOLS_ROOT, workspace);
	assert.equal(pushEnv.SOURCE_ROOT, workspace);
	assert.equal(pushEnv.DRY_RUN, "false", "tag push 不能误用 dry_run");
	const pushDownstream = runDownstream(pushEnv);
	assert.equal(pushDownstream.status, 0, pushDownstream.stdout + pushDownstream.stderr);

	// dispatch：源码=目标 tag 树，工具=.trusted-tools。
	fs.writeFileSync(envFile, "");
	const dispatch = runResolve({
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF_TYPE: "branch",
		GITHUB_REF_NAME: "develop",
		INPUT_TAG: "v3.4.1-alpha.3",
		INPUT_DRY_RUN: "false",
		INPUT_RESUME_UNKNOWN: "false",
		INPUT_RESUME_REASON: "",
	});
	assert.equal(dispatch.status, 0, dispatch.stdout + dispatch.stderr);
	const dispatchEnv = readEnv();
	assert.equal(dispatchEnv.TOOLS_ROOT, trusted);
	assert.equal(dispatchEnv.SOURCE_ROOT, workspace);
	assert.ok(fs.statSync(dispatchEnv.TOOLS_ROOT).isDirectory());
	assert.ok(fs.statSync(dispatchEnv.SOURCE_ROOT).isDirectory());
	const dispatchDownstream = runDownstream(dispatchEnv);
	assert.equal(dispatchDownstream.status, 0, dispatchDownstream.stdout + dispatchDownstream.stderr);
	assert.equal(dispatchEnv.DRY_RUN, "false");

	// dry_run + 空 tag：从源码版本派生 tag，仍写入跨步骤 env。
	fs.writeFileSync(envFile, "");
	const dry = runResolve({
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF_TYPE: "branch",
		GITHUB_REF_NAME: "feature/release-pipeline-fixes",
		INPUT_TAG: "",
		INPUT_DRY_RUN: "true",
		INPUT_RESUME_UNKNOWN: "false",
		INPUT_RESUME_REASON: "",
	});
	assert.equal(dry.status, 0, dry.stdout + dry.stderr);
	const dryEnv = readEnv();
	assert.equal(dryEnv.DRY_RUN, "true");
	assert.equal(dryEnv.TAG, "v3.4.1-alpha.3");
	assert.equal(dryEnv.TOOLS_ROOT, trusted);
	assert.equal(dryEnv.SOURCE_ROOT, workspace);
	const dryDownstream = runDownstream(dryEnv);
	assert.equal(dryDownstream.status, 0, dryDownstream.stdout + dryDownstream.stderr);

	// 受信工具缺失：必须在写 env/进入发布前 fail-closed。
	fs.rmSync(trusted, { recursive: true, force: true });
	fs.writeFileSync(envFile, "");
	const missing = runResolve({
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF_TYPE: "branch",
		GITHUB_REF_NAME: "develop",
		INPUT_TAG: "v3.4.1-alpha.3",
		INPUT_DRY_RUN: "false",
		INPUT_RESUME_UNKNOWN: "false",
		INPUT_RESUME_REASON: "",
	});
	assert.notEqual(missing.status, 0);
	assert.match(`${missing.stdout}${missing.stderr}`, /trusted-tools-missing|trusted-tools-stale|tools-root-invalid/);
});


test("workflow #219 dry-run: dispatch-only, skips publish/tags/ledger, still runs prepare/attempt/identity", () => {
	const resolve = blockByName("Resolve release tag kind and version").run;
	// 仅 workflow_dispatch 可开启；push 永远按正式发布。
	assert.match(resolve, /workflow_dispatch/);
	assert.match(resolve, /INPUT_DRY_RUN/);
	assert.match(resolve, /printf 'DRY_RUN=%s\\n' "\$dry_run" >> "\$GITHUB_ENV"/);
	assert.match(resolve, /dry_run="false"/);
	assert.match(resolve, /tag="v\$\(node -p "require\('\.\/package\.json'\)\.version"\)"/);

	// 跳过点：publish / dist-tag / published integrity / 真实台账 push。
	const carrier = blockByName("Publish carrier").run;
	assert.match(carrier, /DRY_RUN[\s\S]*?would publish carrier/);
	assert.match(carrier, /release_meta_mark publishing "dry-run publish attempt: carrier/);
	assert.match(blockByName("Publish plugin").run, /DRY_RUN[\s\S]*?would publish plugin/);
	assert.match(blockByName("Set and verify channel / app / latest dist-tags").run, /DRY_RUN[\s\S]*?skip npm dist-tag add\/rm and verify-tags/);
	assert.match(blockByName("Verify published tarball integrity").run, /DRY_RUN[\s\S]*?skip published tarball integrity/);
	const helpers = blockByName("Write release-meta helper functions").run;
	assert.match(helpers, /DRY_RUN[\s\S]*?would push release-meta/);
	assert.match(helpers, /DRY_RUN_POLICY/);

	// 仍然执行：prepare、attempt 标记、本地产物身份、dry-run 摘要。
	assert.match(blockByName("Decide publish state, build frontier, and dist-tag movements").run, /release-gate\.mjs" prepare/);
	assert.match(helpers, /release_meta_mark/);
	assert.match(blockByName("Dry run local artifact identity").run, /carrier\.pluginContentSha256 !== manifest\.plugin\.contentSha256/);
	const summary = stepByName("Dry run summary");
	assert.equal(summary.if, "${{ env.DRY_RUN == '1' }}");
	assert.match(summary.run, /DRY RUN SUMMARY/);
	assert.match(summary.run, /would publish carrier/);
	assert.match(summary.run, /would publish plugin/);
	// 真实 npm publish 不得在 dry 分支之前执行（用实际命令匹配，避免命中注释/echo）。
	assert.match(carrier, /DRY_RUN[\s\S]*?exit 0[\s\S]*?npm publish "\$carrier_file"/);
	assert.match(blockByName("Publish plugin").run, /DRY_RUN[\s\S]*?exit 0[\s\S]*?npm publish "\$plugin_file"/);
	// plugin SRI 记录进入 intent。
	assert.match(blockByName("Record release intent (submitted) in release-meta").run, /--plugin-integrity "\$plugin_integrity"/);
	assert.match(blockByName("Record release intent (submitted) in release-meta").run, /plugin_integrity="sha512-/);
});
