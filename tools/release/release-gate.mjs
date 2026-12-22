#!/usr/bin/env node
// CI 发布门禁 helper（issue #43）：把 workflow 中**可测试的发布政策判定**集中到 CLI，
// 让 publish-npm.yml 只做编排（checkout / 构建 / npm publish / release-meta 提交）。
//
// 子命令：
//   prepare          tag 身份 + 发布状态判定 + build 前沿校验 + app/latest 决策，
//                    输出 GITHUB_ENV（--github-env）与机器可读 JSON（--json）。
//   record-intent   提交 registry **之前**写入 release 意图（submitted）。
//   mark-intent     unknown / published / failed 状态更新（人工恢复也用它）。
//   verify-tags     发布后 dist-tag 校验（不回退、通道/最新指针符合决策）。
//   verify-readonly 全发布旧 tag 重跑的只读幂等校验（不要求当前 channel 等于旧版本）。
//
// 本工具只做判定与文件写入；npm publish / git push 由 workflow 执行（本工具零 npm 写入）。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fileIntegrity, loadAdapters, parsePubspecVersion, readPublishedCarriers } from "./lib/release-adapters.mjs";
import {
	recoveryEvidenceDigest,
	validateRecoveryEvidence,
} from "./release-recovery-evidence.mjs";
import {
	DEFAULT_ARTIFACT_WAIT_MINUTES,
	DEFAULT_POLL_INTERVAL_SECONDS,
	DEFAULT_TOTAL_BUDGET_MINUTES,
	pollVisibility,
	visibilityPlan,
} from "./lib/release-visibility.mjs";
// #220 S2-lite：恢复证据来自我们自己的 arm 账本（record-arm / record-verified），
// 不再读取 GitHub UI 元数据（release-run-evidence.mjs 降级为只读诊断工具）。
import { exactCarrierAliasChecks, pluginPublishTag } from "../../dsh-mobile-app/tools/lib/release-checks.mjs";
import {
	PUBLISH_STATES,
	OPEN_INTENT_STATUSES,
	appDistTagDecision,
	assertNewBuild,
	applyReleaseIntent,
	channelDistTagDecision,
	compareSemver,
	assertNoOpenReleaseIntents,
	assertPublishStateSupported,
	channelConvergence,
	classifyPublishState,
	computePublishedFrontier,
	frontierInputFromCarriers,
	latestDistTagDecision,
	latestReleaseIntent,
	markReleaseIntent,
	parseAppVersion,
	parseBuildPolicy,
	parseCarrierVersion,
	parseReleaseTag,
	reason,
	attachRecovery,
	closeRelease,
	assertLedgerTracked,
	isLedgerTracked,
	sealedExpectation,
	LEDGER_VERSION,
	appendArm,
	appendVerified,
	armState,
	latestArm,
	armsOf,
	serializeBuildPolicy,
	validateReleaseIntent,
	verifyDistTagsAfterPublish,
} from "./lib/release-policy.mjs";

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TOOLS_DIR, "../..");

const USAGE = `用法:
  node tools/release/release-gate.mjs prepare --tag vX.Y.Z[-pre] --policy FILE [--root DIR]
        [--registry URL] [--adapters MODULE] [--github-env FILE] [--json]
  node tools/release/release-gate.mjs record-intent --policy FILE --tag vX.Y.Z[-pre] [--build N]
        --carrier-file FILE [--integrity sha512-...（仅作交叉核对）] [--manifest FILE]
        [--run-id N] [--run-attempt N] [--commit SHA]
        [--resume --operator NAME --evidence FILE --confirm-no-manual-publish TEXT --reason TEXT]
              # R04：账本 + 完整 CI 历史 + 原件 + registry + 本人确认「无额外人工发布」
        [--abandon --operator NAME --evidence FILE --confirm-terminate TEXT --reason TEXT]
              # R06：安全终止（carrier 已核验、插件未派发且有证据）
        [--converge --operator NAME --reason TEXT]
              # R05：双包已见时只补结账/修落后指针（零 publish）
        [--tools-ref SHA] [--root DIR] [--out FILE] [--json]
  node tools/release/release-gate.mjs recovery-plan --policy FILE --tag vX.Y.Z[-pre]
        --action resume-plugin|converge|terminate [--evidence FILE]
        [--owner-operator NAME] [--tools-ref SHA] [--root DIR] [--registry URL]
        [--adapters MODULE] [--github-env FILE] [--json]
  node tools/release/release-gate.mjs record-arm --policy FILE --tag vX.Y.Z[-pre] --kind carrier|plugin
        --carrier-file FILE | --plugin-file FILE --run-id N [--run-attempt N]
        [--tools-commit SHA] [--event-id ID] [--out FILE] [--json]
        （#220 S2-lite：发布**之前**写 arm；写不进就不许发布）
  node tools/release/release-gate.mjs record-verified --policy FILE --tag vX.Y.Z[-pre] --kind carrier|plugin
        [--run-id N] [--root DIR] [--registry URL] [--adapters MODULE] [--out FILE] [--json]
  node tools/release/release-gate.mjs verify-artifact --policy FILE --tag vX.Y.Z[-pre] --kind carrier|plugin
        --carrier-file FILE | --plugin-file FILE [--json]
  node tools/release/release-gate.mjs assert-staging --publish-tag TAG [--json]
        （发布前断言 npm publish 只写 staging；app/latest/alpha/rc 一律拒绝）
  node tools/release/release-gate.mjs mark-intent --policy FILE --tag vX.Y.Z[-pre]
        --status unknown|published|failed [--note TEXT] [--operator NAME]
        [--integrity sha512-...] [--plugin-integrity sha512-...] [--out FILE] [--json]
        （published 要求双端 arm 已 verified，并以 registry 实测收口；failed 是释放型动作，
         要求双端 arm 都不存在且 registry 无正信号，或双端都已 verified；手填文件不能绕过）
  node tools/release/release-gate.mjs verify-tags --root DIR [--registry URL] [--adapters MODULE] [--json]
        --plugin-version V --carrier-version V-app --plugin-tag TAG --state STATE
        [--app-decision move|keep] [--app-before V] [--latest-before V] [--latest-decision move|keep]
        [--channel-decision move|keep|staging] [--channel-before V]
  node tools/release/release-gate.mjs verify-package --root DIR [--dist DIR] --plugin-version V
        --carrier-version V-app --build N [--json]
  node tools/release/release-gate.mjs verify-readonly --policy FILE --tag v... --plugin-version V
        --carrier-version V-app [--root DIR] [--registry URL] [--adapters MODULE] [--json]
  node tools/release/release-gate.mjs wait-visible --version V --requested-at RFC3339Z
        [--wait-minutes 60] [--budget-started-at RFC3339Z] [--budget-minutes 190]
        [--interval-seconds 10] [--package NAME] [--root DIR] [--registry URL]
        [--adapters MODULE] [--json]
        （#221 R03：每制品从请求时刻独立只读等待；超时=unknown 阻断，绝不重发）`;

function parseArgs(rawArgv) {
	// 支持 `--registry=URL` 写法：先把 `--key=value` 规范成两个 token，避免
	// 「照抄文档里的 --registry=… 直接 release-gate-cli-invalid」（S1.5 复审 P2-2）。
	const argv = [];
	for (const arg of rawArgv) {
		const match = /^(--[a-z][a-z-]*)=(.*)$/.exec(arg);
		if (match) argv.push(match[1], match[2]);
		else argv.push(arg);
	}
	const options = {
		command: argv[0] ?? "",
		tag: null,
		policy: null,
		root: REPO_ROOT,
		registry: process.env.DSH_RELEASE_REGISTRY ?? null,
		adaptersPath: null,
		githubEnv: null,
		dist: null,
		json: false,
		build: null,
		integrity: null,
		out: null,
		status: null,
		note: "",
		pluginIntegrity: null,
		carrierFile: null,
		manifest: null,
		runId: null,
		runAttempt: null,
		abandon: false,
		kind: null,
		pluginFile: null,
		toolsCommit: null,
		eventId: null,
		publishTag: null,
		pluginVersion: null,
		carrierVersion: null,
		pluginTag: null,
		state: null,
		appDecision: null,
		appBefore: null,
		latestBefore: null,
		latestDecision: null,
		channelDecision: null,
		channelBefore: null,
		resume: false,
		version: null,
		requestedAt: null,
		waitMinutes: null,
		budgetStartedAt: null,
		budgetMinutes: null,
		intervalSeconds: null,
		packageName: null,
		evidence: null,
		confirmNoManualPublish: null,
		confirmTerminate: null,
		reason: null,
		toolsRef: null,
		repo: null,
		mode: null,
		converge: false,
		action: null,
		commit: null,
	};
	const take = (index) => argv[index];
	for (let index = 1; index < argv.length; index += 1) {
		const arg = argv[index];
		switch (arg) {
			case "--tag": options.tag = take(++index); break;
			case "--policy": options.policy = path.resolve(take(++index)); break;
			case "--root": options.root = path.resolve(take(++index)); break;
			case "--registry": options.registry = take(++index); break;
			case "--adapters": options.adaptersPath = take(++index); break;
			case "--github-env": options.githubEnv = path.resolve(take(++index)); break;
			case "--dist": options.dist = path.resolve(take(++index)); break;
			case "--json": options.json = true; break;
			case "--build": options.build = Number.parseInt(take(++index), 10); break;
			case "--integrity": options.integrity = take(++index); break;
			case "--out": options.out = path.resolve(take(++index)); break;
			case "--status": options.status = take(++index); break;
			case "--note": options.note = take(++index); break;
			case "--plugin-integrity": options.pluginIntegrity = take(++index); break;
			case "--carrier-file": options.carrierFile = path.resolve(take(++index)); break;
			case "--manifest": options.manifest = path.resolve(take(++index)); break;
			case "--run-id": options.runId = Number.parseInt(take(++index), 10); break;
			case "--run-attempt": options.runAttempt = Number.parseInt(take(++index), 10); break;
			case "--abandon": options.abandon = true; break;
			case "--operator": options.operator = take(++index); break;
			case "--kind": options.kind = take(++index); break;
			case "--plugin-file": options.pluginFile = path.resolve(take(++index)); break;
			case "--tools-commit": options.toolsCommit = take(++index); break;
			case "--event-id": options.eventId = take(++index); break;
			case "--publish-tag": options.publishTag = take(++index); break;
			case "--plugin-version": options.pluginVersion = take(++index); break;
			case "--carrier-version": options.carrierVersion = take(++index); break;
			case "--plugin-tag": options.pluginTag = take(++index); break;
			case "--state": options.state = take(++index); break;
			case "--app-decision": options.appDecision = take(++index); break;
			case "--app-before": options.appBefore = take(++index); break;
			case "--latest-before": options.latestBefore = take(++index); break;
			case "--latest-decision": options.latestDecision = take(++index); break;
			case "--channel-decision": options.channelDecision = take(++index); break;
			case "--channel-before": options.channelBefore = take(++index); break;
			case "--resume": options.resume = true; break;
			case "--version": options.version = take(++index); break;
			case "--requested-at": options.requestedAt = take(++index); break;
			case "--wait-minutes": options.waitMinutes = Number.parseInt(take(++index), 10); break;
			case "--budget-started-at": options.budgetStartedAt = take(++index); break;
			case "--budget-minutes": options.budgetMinutes = Number.parseInt(take(++index), 10); break;
			case "--interval-seconds": options.intervalSeconds = Number.parseInt(take(++index), 10); break;
			case "--package": options.packageName = take(++index); break;
			case "--evidence": options.evidence = path.resolve(take(++index)); break;
			case "--confirm-no-manual-publish": options.confirmNoManualPublish = take(++index); break;
			case "--confirm-terminate": options.confirmTerminate = take(++index); break;
			case "--reason": options.reason = take(++index); break;
			case "--tools-ref": options.toolsRef = take(++index); break;
			case "--repo": options.repo = take(++index); break;
			case "--mode": options.mode = take(++index); break;
			case "--converge": options.converge = true; break;
			case "--action": options.action = take(++index); break;
			case "--commit": options.commit = take(++index); break;
			case "--help": case "-h": options.help = true; break;
			default: throw new Error(`未知参数: ${arg}`);
		}
	}
	return options;
}

function readJson(file) {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

function failResult(reasons, extra = {}) {
	return { ok: false, reasons, ...extra };
}

function appendGitHubEnv(file, variables) {
	if (!file) return;
	const lines = [];
	for (const [key, value] of Object.entries(variables)) {
		if (value === null || value === undefined) continue;
		const text = String(value);
		if (text.includes("\n")) throw new Error(`GITHUB_ENV 值不得包含换行: ${key}`);
		lines.push(`${key}=${text}`);
	}
	fs.appendFileSync(file, `${lines.join("\n")}\n`, "utf8");
}

function loadPolicyFile(file) {
	let text;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		return failResult([reason("release-meta-missing", `${file}: ${String(error?.message ?? error)}`)]);
	}
	const parsed = parseBuildPolicy(text);
	if (!parsed.ok) return failResult(parsed.reasons);
	return { ok: true, policy: parsed.policy, text };
}

function readLocalIdentity(root) {
	const reasons = [];
	let packageJson;
	try {
		packageJson = readJson(path.join(root, "package.json"));
	} catch (error) {
		reasons.push(reason("package-json-invalid", String(error?.message ?? error)));
		return { ok: false, reasons };
	}
	let pubspecText;
	try {
		pubspecText = fs.readFileSync(path.join(root, "dsh-mobile-app", "pubspec.yaml"), "utf8");
	} catch (error) {
		reasons.push(reason("pubspec-missing", String(error?.message ?? error)));
		return { ok: false, reasons };
	}
	const pubspec = parsePubspecVersion(pubspecText);
	if (pubspec === null) reasons.push(reason("pubspec-version-invalid", "需要 X.Y.Z+N"));
	const aliasChecks = exactCarrierAliasChecks(packageJson);
	for (const check of aliasChecks.filter((item) => !item.pass)) {
		reasons.push(reason("exact-carrier-alias-check-failed", `${check.name}: ${check.detail}`));
	}
	return {
		ok: reasons.length === 0,
		reasons,
		packageJson,
		pubspec,
		pluginVersion: typeof packageJson.version === "string" ? packageJson.version : "",
	};
}

/** prepare：CI 发布前判定（不发布、不写 release-meta）。 */
export async function gatePrepare({ adapters, root = REPO_ROOT, tag, policy, packageName = null, mode = "normal" } = {}) {
	const reasons = [];
	// #221 R05/R04：模式决定「这次 prepare 是普通 tag 重跑，还是已获单独授权的恢复/收敛」。
	//   normal：正常 tag 触发的发布；部分发布一律拒绝（续发必须走独立授权的 resume dispatch）。
	//   resume：已 token 化的插件续发（dispatch 已完成证据校验与 --resume 授权）。
	//   repair：双包已见时只补标签/结案（零 publish，dispatch 已完成 --converge 授权）。
	if (!["normal", "resume", "repair"].includes(mode)) {
		return failResult([reason("prepare-mode-invalid", `mode=${JSON.stringify(mode)} 只接受 normal/resume/repair`)]);
	}
	const identity = readLocalIdentity(root);
	if (!identity.ok) return failResult(identity.reasons);
	const name = packageName ?? identity.packageJson.name;
	const parsedTag = parseReleaseTag(tag);
	if (parsedTag === null) return failResult([reason("tag-version-invalid", String(tag))]);
	if (parsedTag.kind === "prerelease-other") return failResult([reason("tag-kind-unsupported", `${tag} 只支持 alpha/rc/stable`)]);
	if (identity.pluginVersion !== parsedTag.pluginVersion) {
		reasons.push(reason("tag-version-mismatch", `tag=${parsedTag.pluginVersion} package.json=${identity.pluginVersion}`));
	}
	if (identity.pubspec === null) reasons.push(reason("pubspec-version-invalid", "pubspec.yaml 需要 X.Y.Z+N"));
	else if (identity.pubspec.core !== parsedTag.core) {
		reasons.push(reason("app-core-mismatch", `pubspec core=${identity.pubspec.core} tag core=${parsedTag.core}`));
	}
	if (reasons.length > 0) return failResult(reasons);

	const pluginVersion = parsedTag.pluginVersion;
	const build = identity.pubspec.build;
	const carrierVersion = `${pluginVersion}-app`;
	const pluginTag = pluginPublishTag(pluginVersion);
	if (!pluginTag) return failResult([reason("plugin-dist-tag-invalid", pluginVersion)]);

	const policyResult = loadPolicyFile(policy);
	if (!policyResult.ok) return failResult(policyResult.reasons);
	const buildPolicy = policyResult.policy;
	// #220 S2-lite：任何未核销 arm（armed）都表示「可能有在途写」——在核销或恢复之前，
	// 普通重跑不得再发布。这是 arm 作为发布前置条件的直接后果。
	const preparedIntent = latestReleaseIntent(buildPolicy, tag);
	if (preparedIntent) {
		// #220 收口（复审 P1-3）：账本前的 open 意图没有 arms 证据，不能走新发布/恢复流程；
		// 已终态的历史 tag 只读重跑不受影响。
		if (OPEN_INTENT_STATUSES.includes(preparedIntent.status) && !isLedgerTracked(preparedIntent)) {
			return failResult(
				[reason("legacy-unproven", `${tag} 的未结意图是账本前（legacy）格式：没有 arms 证据，按 §10.3 走平台侧人工核销`)],
				{ state: "legacy" },
			);
		}
		for (const kind of ["carrier", "plugin"]) {
			if (armState(preparedIntent, kind) === "armed") {
				return failResult(
					[reason("arm-unsettled", `${tag} 的 ${kind} 有未核销 arm：可能有在途写，须先核销或按 §10.3 恢复`)],
					{ state: "unsettled" },
				);
			}
		}
	}
	// legacy 白名单只约束新发布；已发布历史 tag 的重跑仍走只读幂等（由 assertNewBuild 判定）。
	const legacyTag = buildPolicy.legacyTags.includes(tag);

	// 已发布状态判定必须**先于** build/动态通道校验（旧 tag 重跑幂等）。
	let versions;
	try {
		versions = adapters.npm.listVersions(name);
	} catch (error) {
		return failResult([reason("npm-metadata-unavailable", String(error?.message ?? error))]);
	}
	const pluginVisible = versions.includes(pluginVersion);
	const carrierVisible = versions.includes(carrierVersion);
	const state = classifyPublishState(pluginVisible, carrierVisible);
	const stateSupport = assertPublishStateSupported(state);
	if (!stateSupport.ok) return failResult(stateSupport.reasons);

	// unknown/未关闭意图阻断的是**后续发布与通道移动**；已完全发布的旧 tag 只读重跑不受影响。
	// 但重跑必须**报告**残留的未关闭意图（m7）：发布已完成而意图没关闭时，需人工按
	// docs/10-release.md §10.3 用 registry integrity 标记 published 并推送 release-meta。
	let leftoverIntent = null;
	const tagIntent = latestReleaseIntent(buildPolicy, tag);
	const openTagIntent = tagIntent && OPEN_INTENT_STATUSES.includes(tagIntent.status) ? tagIntent : null;
	if (state === PUBLISH_STATES.FULLY_PUBLISHED) {
		// #220 S1：双可见但意图未结时**不得**再走「已完成重跑」捷径（旧实现只打 warning 就
		// 只读成功，于是关闭意图的步骤被永久跳过、后续发布被静默卡住）。
		// #221 R05：只有显式 repair 模式（独立 dispatch + --converge 授权）才允许继续，
		// 且下文把 publish 决策强制为「已发布、不得再发」。
		if (openTagIntent) {
			const lastIntent = openTagIntent;
			leftoverIntent = lastIntent;
			if (mode !== "repair") {
				return failResult(
					[reason("intent-open-needs-resume", `${tag} 的插件与载体都已可见，但发布意图仍是 ${lastIntent.status}；不得按「已完成重跑」跳过关闭步骤`)],
					{
						state,
						pluginVisible,
						carrierVisible,
						leftoverIntent,
						nextAction: "按 docs/10-release.md §10.3 授权后走 converge（只补标签/结案，零 publish）：record-intent --converge --operator … --reason … 后 prepare --mode repair",
					},
				);
			}
			if (!isLedgerTracked(lastIntent)) {
				return failResult([reason("legacy-unproven", `${tag} 是账本前意图：没有 arm/verified 证据，不得收敛`)], { state });
			}
			for (const kind of ["carrier", "plugin"]) {
				if (armState(lastIntent, kind) !== "verified") {
					return failResult([reason("arm-not-verified", `${tag} 的 ${kind} 未 verified：双包已见也不能动标签`)], { state });
				}
			}
		}
	} else {
		const intents = assertNoOpenReleaseIntents(buildPolicy, { tag });
		if (!intents.ok) return failResult(intents.reasons);
	}

	// ── #220 S1-2：给出 carrier-published 之前**必须先判 plugin** ────────────────────
	// 顺序不可交换：carrier 可见只说明载体落地，插件可能已被接受但尚未可见（v3.4.1 的
	// 迟到可见事故）。因此这里先读严格 time 视图，再允许任何「续发插件」的结论。
	let timeView = { k: "unavailable", reason: "missing" };
	try {
		timeView = typeof adapters.npm.versionTimes === "function"
			? adapters.npm.versionTimes(name)
			: { k: "unavailable", reason: "missing" };
	} catch (error) {
		return failResult([reason("npm-metadata-unavailable", String(error?.message ?? error))]);
	}
	const timeHas = (version) => timeView.k === "valid" && timeView.value instanceof Map && timeView.value.has(version);
	const timeDetail = timeView.k === "valid" ? "valid" : `unavailable:${timeView.reason}`;
	const timeReport = { k: timeView.k, ...(timeView.k === "valid" ? { entries: [...timeView.value.keys()] } : { reason: timeView.reason }) };

	let partialCarrierMetadata = null;
	// 状态=carrier 已可见、插件未可见：这正是「可续发插件」的分支，必须先证明插件未被接受。
	// #221 R04/R06：普通 tag 重跑**不得**当恢复用——续发插件必须有单独授权（resume dispatch）。
	if (state === PUBLISH_STATES.PARTIAL_CARRIER) {
		if (mode === "normal") {
			return failResult(
				[reason("partial-release-needs-authorized-resume", `${tag} 只有 carrier 可见：中断恢复必须走单独授权的恢复入口（publish-npm.yml dispatch action=resume-plugin），普通 tag 重跑不得续发插件`)],
				{ state, pluginVisible, carrierVisible },
			);
		}
		if (mode === "repair") {
			return failResult([reason("recovery-not-fully-visible", `repair 只用于双包已见（当前 state=${state}）`)], { state });
		}
		if (timeView.k !== "valid") {
			return failResult(
				[reason("plugin-time-unavailable", `plugin ${pluginVersion} 的 npm time 视图不可用（${timeDetail}）：无法证明插件未被接受，禁止续发插件`)],
				{ state, pluginVisible, carrierVisible, timeView: timeReport },
			);
		}
		if (timeHas(pluginVersion)) {
			return failResult(
				[reason("release-visibility-unknown", `plugin ${pluginVersion} 在 npm time 中已有条目但 versions 尚不可见：accepted-not-visible，禁止重发/禁止续发插件`)],
				{ state, pluginVisible, carrierVisible, timeView: timeReport },
			);
		}
		// 没有 arm 证据（本 tag 的未结意图）→ 无法证明「插件从未被本次会话 arm」，不得降级续发。
		if (!openTagIntent) {
			return failResult(
				[reason("plugin-arm-evidence-missing", `${tag} 没有对应的未结发布意图：无法证明插件 arm 属于本次会话，禁止续发插件`)],
				{ state, pluginVisible, carrierVisible, timeView: timeReport },
			);
		}
		if (openTagIntent.pluginVersion !== pluginVersion || openTagIntent.carrierVersion !== carrierVersion) {
			return failResult(
				[reason("plugin-arm-evidence-mismatch", `${tag} 的意图是 ${openTagIntent.pluginVersion}/${openTagIntent.carrierVersion}，与本次 ${pluginVersion}/${carrierVersion} 不一致`)],
				{ state, pluginVisible, carrierVisible, timeView: timeReport },
			);
		}
		// #220 S1-3：续发插件前必须核**已发布 carrier 的身份**——期望 integrity 缺失、registry
		// 观测不到、或与期望不符，都不允许把「可见的 carrier」当成已核身份继续发布插件。
		try {
			partialCarrierMetadata = adapters.npm.viewVersion(name, carrierVersion);
		} catch (error) {
			return failResult([reason("npm-metadata-unavailable", String(error?.message ?? error))]);
		}
		const observedCarrierIntegrity = typeof partialCarrierMetadata?.dist?.integrity === "string"
			? partialCarrierMetadata.dist.integrity
			: null;
		if (typeof openTagIntent.integrity !== "string" || openTagIntent.integrity === "") {
			return failResult(
				[reason("artifact-identity-missing", `${tag} 的意图没有记录期望 integrity：无法核验已发布 carrier 的身份，先按 §10.3 人工核销`)],
				{ state, pluginVisible, carrierVisible, timeView: timeReport },
			);
		}
		if (observedCarrierIntegrity === null) {
			return failResult(
				[reason("artifact-identity-missing", `${carrierVersion}: registry 未给出 dist.integrity，无法核验已发布 carrier 身份`)],
				{ state, pluginVisible, carrierVisible, timeView: timeReport },
			);
		}
		if (observedCarrierIntegrity !== openTagIntent.integrity) {
			return failResult(
				[reason("artifact-identity-mismatch", `${carrierVersion}: registry=${observedCarrierIntegrity} 期望=${openTagIntent.integrity}，不得续发插件`)],
				{ state, pluginVisible, carrierVisible, timeView: timeReport },
			);
		}
	}

	// 状态=两端都不可见：time 若已有本次坐标的正信号（accepted-not-visible），不得当作全新发布；
	// 同 tag 有未结意图但 time 不可读时同样不能重发（无法证明上次请求未被接受）。
	if (state === PUBLISH_STATES.FRESH) {
		if (mode === "repair") {
			return failResult([reason("recovery-not-fully-visible", "repair 只用于双包已见；fresh 状态没有可收敛的标签")], { state });
		}
		if (timeHas(pluginVersion) || timeHas(carrierVersion)) {
			return failResult(
				[reason("release-visibility-unknown", `本次 ${pluginVersion}/${carrierVersion} 在 npm time 中已有条目但 versions 不可见：accepted-not-visible，禁止重发`)],
				{ state, pluginVisible, carrierVisible, timeView: timeReport },
			);
		}
		if (openTagIntent && timeView.k !== "valid") {
			return failResult(
				[reason("release-visibility-unknown", `同 tag 存在未结意图（${openTagIntent.status}）但 npm time 视图不可用（${timeDetail}）：无法证明上次请求未被接受，禁止重发`)],
				{ state, pluginVisible, carrierVisible, timeView: timeReport },
			);
		}
	}

	const published = readPublishedCarriers({ npm: adapters.npm, packageName: name });
	if (!published.ok) return failResult(published.reasons);
	const frontierInput = frontierInputFromCarriers(published.carriers);

	let frontier = 0;
	let partialOwnCarrierBuild = null;
	if (state === PUBLISH_STATES.PARTIAL_CARRIER) {
		const ownMetadata = partialCarrierMetadata;
		const ownAppVersion = ownMetadata?.appVersion;
		const ownParsed = typeof ownAppVersion === "string" ? parseAppVersion(ownAppVersion) : null;
		if (ownParsed === null || ownParsed.build === null) {
			return failResult([reason("carrier-app-version-missing", `${carrierVersion}: ${JSON.stringify(ownAppVersion)}`)]);
		}
		partialOwnCarrierBuild = ownParsed.build;
		const excluded = {
			...frontierInput,
			newCarrierAppVersions: frontierInput.newCarrierAppVersions.filter((entry) => entry.version !== carrierVersion),
		};
		const excludedFrontier = computePublishedFrontier({ ...excluded, legacyCarriers: buildPolicy.legacyCarriers });
		if (!excludedFrontier.ok) return failResult(excludedFrontier.reasons);
		frontier = excludedFrontier.frontier;
	} else {
		const computed = computePublishedFrontier({ ...frontierInput, legacyCarriers: buildPolicy.legacyCarriers });
		if (!computed.ok) return failResult(computed.reasons);
		frontier = computed.frontier;
	}

	const buildCheck = assertNewBuild({
		build,
		watermark: buildPolicy.watermark,
		frontier,
		fullyPublished: state === PUBLISH_STATES.FULLY_PUBLISHED,
		partialOwnCarrierBuild,
		legacyTag,
	});
	if (!buildCheck.ok) return failResult(buildCheck.reasons);

	// app / latest 指针：先比较后移动。
	let distTags;
	try {
		distTags = adapters.npm.distTags(name);
	} catch (error) {
		return failResult([reason("npm-metadata-unavailable", String(error?.message ?? error))]);
	}
	const appCurrent = distTags?.app ?? null;
	const latestBefore = distTags?.latest ?? null;
	const channelCurrent = distTags?.[pluginTag] ?? null;
	const appDecision = appDistTagDecision(appCurrent, carrierVersion);
	if (appDecision.action === "manual") {
		return failResult([reason("app-pointer-manual-recovery", `${appDecision.reason}: app=${JSON.stringify(appCurrent)}`)]);
	}
	const latestDecision = latestDistTagDecision(pluginVersion, latestBefore);
	if (latestDecision.action === "manual") {
		return failResult([reason("latest-invalid", `${latestDecision.reason}: latest=${JSON.stringify(latestBefore)}`)]);
	}
	// alpha/rc 的 channel 反回退（设计稿 §5.2.7）：候选不比当前 channel 新时不得移动 channel，
	// 插件用 staging tag 发布。stable 的 latest 由 latestDecision 处理。
	let channelDecision;
	if (parsedTag.kind === "stable") {
		channelDecision = { action: latestDecision.action === "move" ? "move" : "keep", reason: `stable-${latestDecision.action}` };
	} else if (state === PUBLISH_STATES.FULLY_PUBLISHED) {
		// repair 只允许把落后指针向前补；normal 的只读重跑保持 keep（不改动任何指针）。
		channelDecision = mode === "repair"
			? channelDistTagDecision(pluginVersion, channelCurrent)
			: { action: "keep", reason: "fully-published-readonly" };
		if (channelDecision.action === "manual") {
			return failResult([reason("channel-invalid", `${channelDecision.reason}: ${pluginTag}=${JSON.stringify(channelCurrent)}`)]);
		}
	} else {
		channelDecision = channelDistTagDecision(pluginVersion, channelCurrent);
		if (channelDecision.action === "manual") {
			return failResult([reason("channel-invalid", `${channelDecision.reason}: ${pluginTag}=${JSON.stringify(channelCurrent)}`)]);
		}
	}

	// #220 S1：只读重跑必须把「通道是否收敛」纳入判定。双可见 + 意图已结但消费者通道
	// 落后于本次候选时不得报成功——否则通道失败会被只读 PASS 掩盖（R5）。
	let convergenceReport = null;
	if (state === PUBLISH_STATES.FULLY_PUBLISHED && mode !== "repair") {
		const convergence = channelConvergence({
			tagKind: parsedTag.kind,
			pluginVersion,
			channelTag: pluginTag,
			channelCurrent,
			latestCurrent: latestBefore,
		});
		if (!convergence.ok) {
			return failResult(convergence.reasons, { state, pluginVisible, carrierVisible, convergence });
		}
		convergenceReport = { verdict: convergence.verdict, channel: convergence.channel, current: convergence.current };
	}

	return {
		ok: true,
		reasons: [],
		tag,
		tagKind: parsedTag.kind,
		pluginVersion,
		pluginTag,
		core: parsedTag.core,
		build,
		carrierVersion,
		state,
		pluginVisible,
		carrierVisible,
		watermark: buildPolicy.watermark,
		frontier,
		partialOwnCarrierBuild,
		appCurrent,
		appDecision: appDecision.action,
		appDecisionReason: appDecision.reason,
		latestBefore,
		latestDecision: latestDecision.action,
		latestDecisionReason: latestDecision.reason,
		channelCurrent,
		channelDecision: channelDecision.action,
		channelDecisionReason: channelDecision.reason,
		channelConvergence: convergenceReport,
		timeView: timeReport,
		mode,
		repair: mode === "repair",
		pluginEvidence: state === PUBLISH_STATES.PARTIAL_CARRIER ? "clear-to-resume-plugin" : "not-applicable",
		leftoverIntent,
		policy,
	};
}

function gatePrepareEnv(result) {
	// #220 收口（复审 P1-4）：**npm publish 一律只写 staging**。消费者通道（app / latest /
	// alpha / rc）只能由后续显式 `npm dist-tag add` 在双包身份核验之后移动；publish 自身
	// 绝不携带消费者 tag（否则「carrier 已提交→超时→插件未发」的事故形态会提前移动通道）。
	const stagingTag = "release-staging";
	return {
		TAG: result.tag,
		TAG_KIND: result.tagKind,
		PLUGIN_VERSION: result.pluginVersion,
		PLUGIN_TAG: result.pluginTag,
		PLUGIN_PUBLISH_TAG: stagingTag,
		PLUGIN_STAGING_TAG: stagingTag,
		CARRIER_PUBLISH_TAG: "app-staging",
		APP_STAGING_TAG: "app-staging",
		CHANNEL_DECISION: result.channelDecision,
		CHANNEL_DECISION_REASON: result.channelDecisionReason,
		LEFTOVER_INTENT_STATUS: result.leftoverIntent?.status ?? null,
		LEFTOVER_INTENT_TAG: result.leftoverIntent?.tag ?? null,
		APP_VERSION: `${result.core}+${result.build}`,
		BUILD: result.build,
		CARRIER_VERSION: result.carrierVersion,
		STATE: result.state,
		PLUGIN_ALREADY_PUBLISHED: result.pluginVisible ? "1" : "0",
		CARRIER_ALREADY_PUBLISHED: result.carrierVisible ? "1" : "0",
		WATERMARK: result.watermark,
		FRONTIER: result.frontier,
		APP_CURRENT: result.appCurrent,
		APP_DECISION: result.appDecision,
		APP_DECISION_REASON: result.appDecisionReason,
		LATEST_BEFORE: result.latestBefore,
		LATEST_DECISION: result.latestDecision,
		LATEST_DECISION_REASON: result.latestDecisionReason,
		CHANNEL_CURRENT: result.channelCurrent,
		// #221：让 workflow 知道本次 prepare 属于哪种模式；normal 永远不会承担恢复。
		RECOVERY_MODE: result.mode ?? "normal",
		REPAIR: result.repair ? "1" : "0",
	};
}

async function cmdPrepare(options) {
	// 先做轻量本地身份校验，避免无谓的网络调用；gatePrepare 内部会再次完整校验。
	const identity = readLocalIdentity(options.root);
	const packageName = identity.ok ? identity.packageJson.name : null;
	const adapters = await loadAdapters({
		adaptersPath: options.adaptersPath,
		repoRoot: options.root,
		packageName,
		registry: options.registry,
	});
	const result = await gatePrepare({
		adapters,
		root: options.root,
		tag: options.tag,
		policy: options.policy,
		packageName,
		mode: options.mode ?? "normal",
	});
	if (result.ok) appendGitHubEnv(options.githubEnv, gatePrepareEnv(result));
	return result;
}

/** 原子写策略文件（tmp + rename）：进程被杀也不留半写台账。 */
function writePolicy(file, policy) {
	const text = serializeBuildPolicy(policy);
	const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
	fs.writeFileSync(tmp, text, "utf8");
	fs.renameSync(tmp, file);
}

function sha256OfBuffer(buffer) {
	return crypto.createHash("sha256").update(buffer).digest("hex");
}

/** 产物事实：SRI（sha512-base64）、sha256、字节数——arm 记录的原样来源。 */
function artifactFacts(file) {
	const buffer = fs.readFileSync(file);
	return { sri: fileIntegrity(file), sha256: sha256OfBuffer(buffer), bytes: buffer.length };
}

function requireOperator(options) {
	const operator = String(options.operator ?? process.env.GITHUB_ACTOR ?? "").trim();
	if (operator === "" || operator.length > 120) {
		return { ok: false, reasons: [reason("operator-required", "释放/恢复动作必须记录 operator（--operator 或 GITHUB_ACTOR，≤120 字符）")] };
	}
	return { ok: true, operator };
}

/** 读 registry 快照（versions + 严格 time），失败映射为稳定 reason。 */
async function readRegistrySnapshot(options, packageName) {
	const adapters = await loadAdapters({
		adaptersPath: options.adaptersPath,
		repoRoot: options.root,
		packageName,
		registry: options.registry,
	});
	let versions;
	try {
		versions = adapters.npm.listVersions(packageName);
	} catch (error) {
		return { ok: false, reasons: [reason("npm-metadata-unavailable", String(error?.message ?? error))] };
	}
	let times = { k: "unavailable", reason: "missing" };
	try {
		times = typeof adapters.npm.versionTimes === "function" ? adapters.npm.versionTimes(packageName) : times;
	} catch (error) {
		return { ok: false, reasons: [reason("npm-metadata-unavailable", String(error?.message ?? error))] };
	}
	return { ok: true, adapters, versions, times };
}

/** 插件是否已有正信号（versions 可见，或严格 time 里已有该版本条目）。 */
function pluginPositiveSignal(versions, times, pluginVersion) {
	if (versions.includes(pluginVersion)) return "versions";
	if (times.k === "valid" && times.value.has(pluginVersion)) return "time";
	return null;
}

/**
 * 释放型动作（resume/abandon/failed）共同前置：`time` 必须可读——time 不可用意味着
 * 无法排除「已接受未可见」，任何释放都会制造假证（S1.5 复审 P1-3）。
 */
function requireTimeView(times) {
	if (times.k !== "valid") {
		return { ok: false, reasons: [reason("time-unavailable", `registry time 视图不可用（${times.reason ?? "unknown"}）：无法排除已接受未可见，禁止释放`) ] };
	}
	return { ok: true, reasons: [] };
}

/** 已发布 carrier 的身份核验（对准 arm 里封存的 SRI；外加 App 版本与内容标识）。 */
async function verifyCarrierIdentity(adapters, packageName, intent, carrierVersion, expectedSri) {
	const reasons = [];
	let metadata;
	try {
		metadata = adapters.npm.viewVersion(packageName, carrierVersion);
	} catch (error) {
		return { ok: false, reasons: [reason("npm-metadata-unavailable", String(error?.message ?? error))] };
	}
	const observedIntegrity = typeof metadata?.dist?.integrity === "string" ? metadata.dist.integrity : null;
	if (observedIntegrity === null) {
		reasons.push(reason("artifact-identity-missing", `${carrierVersion}: registry 未给出 dist.integrity`));
	} else if (observedIntegrity !== expectedSri) {
		reasons.push(reason("artifact-identity-mismatch", `${carrierVersion}: registry=${observedIntegrity} arm=${expectedSri}`));
	}
	const expectedAppVersion = intent.appVersion ?? `${String(intent.pluginVersion ?? "").split("-")[0]}+${intent.build}`;
	if (metadata?.appVersion !== expectedAppVersion) {
		reasons.push(reason("carrier-app-version-mismatch", `${carrierVersion}: appVersion=${JSON.stringify(metadata?.appVersion)} 期望=${expectedAppVersion}`));
	}
	if (typeof intent.pluginContentSha256 !== "string" || !/^[0-9a-f]{64}$/.test(intent.pluginContentSha256)) {
		reasons.push(reason("carrier-identity-incomplete", "意图未记录 pluginContentSha256（record-intent 需 --manifest 封存）"));
	} else if (metadata?.pluginContentSha256 !== intent.pluginContentSha256) {
		reasons.push(reason("carrier-content-sha256-mismatch", `${carrierVersion}: pluginContentSha256=${JSON.stringify(metadata?.pluginContentSha256)} 期望=${intent.pluginContentSha256}`));
	}
	return { ok: reasons.length === 0, reasons, observedIntegrity };
}

/** 同一 tag 只允许一个活动会话：其它 open 意图阻断主动续写（S1.5 复审 P1-3）。 */
function requireNoOtherOpenIntents(policy, tag) {
	const reasons = [];
	for (const intent of (Array.isArray(policy.intents) ? policy.intents : [])) {
		if (intent.tag === tag) continue;
		if (["submitted", "unknown"].includes(intent.status)) {
			reasons.push(reason("release-intent-open", `${intent.tag}（${intent.status}）未关闭：不得在同一时刻推进其它 tag 的写事务`));
		}
	}
	return reasons;
}

/**
 * `record-arm`（#220 S2-lite 必做 1）：在每次 npm publish **之前**把 arm 写进权威账本。
 * 写失败/冲突 → 调用方（workflow）必须停止，不得发布。
 */
async function cmdRecordArm(options) {
	const policyResult = loadPolicyFile(options.policy);
	if (!policyResult.ok) return policyResult;
	const parsedTag = parseReleaseTag(options.tag);
	if (parsedTag === null) return failResult([reason("tag-version-invalid", String(options.tag))]);
	if (!["carrier", "plugin"].includes(options.kind)) return failResult([reason("arm-invalid", `--kind=${JSON.stringify(options.kind)} 只接受 carrier/plugin`)]);
	const intent = latestReleaseIntent(policyResult.policy, options.tag);
	if (!intent) return failResult([reason("release-intent-missing", String(options.tag))]);
	const otherOpen = requireNoOtherOpenIntents(policyResult.policy, options.tag);
	if (otherOpen.length > 0) return failResult(otherOpen);
	if (Number.isSafeInteger(options.build) && options.build > 0 && options.build !== intent.build) {
		return failResult([reason("arm-coordinate-mismatch", `--build=${options.build} intent.build=${intent.build}`)]);
	}
	const file = options.kind === "carrier" ? options.carrierFile : options.pluginFile;
	if (!file) return failResult([reason("arm-file-missing", `${options.kind} arm 必须提供 ${options.kind === "carrier" ? "--carrier-file" : "--plugin-file"}`)]);
	let facts;
	try {
		facts = artifactFacts(file);
	} catch (error) {
		return failResult([reason("arm-file-unreadable", `${file}: ${String(error?.message ?? error)}`)]);
	}
	const runId = options.runId ?? Number.parseInt(process.env.GITHUB_RUN_ID ?? "", 10);
	const runAttempt = options.runAttempt ?? Number.parseInt(process.env.GITHUB_RUN_ATTEMPT ?? "", 10);
	if (!Number.isSafeInteger(runId) || runId <= 0) return failResult([reason("arm-run-id-invalid", `runId=${JSON.stringify(options.runId)}`)]);
	const eventId = options.eventId ?? `${runId}-${Number.isSafeInteger(runAttempt) && runAttempt > 0 ? runAttempt : 1}-${options.kind}`;
	const arm = {
		eventId,
		attemptId: eventId,
		kind: options.kind,
		sri: facts.sri,
		sha256: facts.sha256,
		bytes: facts.bytes,
		armedAt: new Date().toISOString(),
		runId,
		runAttempt: Number.isSafeInteger(runAttempt) && runAttempt > 0 ? runAttempt : null,
		tag: options.tag,
		build: intent.build,
		toolsCommit: options.toolsCommit ?? null,
	};
	const result = appendArm(policyResult.policy, { tag: options.tag, arm });
	if (!result.ok) return failResult(result.reasons);
	if (result.changed) writePolicy(options.out ?? options.policy, result.policy);
	return { ok: true, reasons: [], changed: result.changed, arm: result.arm, out: result.changed ? (options.out ?? options.policy) : null };
}

/**
 * `record-verified`：发布完成、registry 实测可见后追加 verified。SRI 必须等于 arm.sri
 * （不做任何手填/覆盖）；写失败时调用方不得把该会话当作已收敛。
 */
async function cmdRecordVerified(options) {
	const policyResult = loadPolicyFile(options.policy);
	if (!policyResult.ok) return policyResult;
	if (!["carrier", "plugin"].includes(options.kind)) return failResult([reason("arm-invalid", `--kind=${JSON.stringify(options.kind)}`)]);
	const intent = latestReleaseIntent(policyResult.policy, options.tag);
	if (!intent) return failResult([reason("release-intent-missing", String(options.tag))]);
	const ledgerCheck = assertLedgerTracked(intent);
	if (!ledgerCheck.ok) return failResult(ledgerCheck.reasons);
	const arm = latestArm(intent, options.kind);
	if (!arm) return failResult([reason("arm-missing", `${options.tag} 没有 ${options.kind} 的 arm：不得凭空写 verified`)]);
	const version = options.kind === "carrier" ? intent.carrierVersion : intent.pluginVersion;
	const packageName = readJson(path.join(options.root, "package.json")).name;
	const snapshot = await readRegistrySnapshot(options, packageName);
	if (!snapshot.ok) return failResult(snapshot.reasons);
	if (!snapshot.versions.includes(version)) {
		return failResult([reason("artifact-not-visible", `${version} 不在 registry versions 中：可见性未确认不得写 verified`)]);
	}
	let metadata;
	try {
		metadata = snapshot.adapters.npm.viewVersion(packageName, version);
	} catch (error) {
		return failResult([reason("npm-metadata-unavailable", String(error?.message ?? error))]);
	}
	const observed = typeof metadata?.dist?.integrity === "string" ? metadata.dist.integrity : null;
	if (observed === null) return failResult([reason("artifact-identity-missing", `${version}: registry 未给出 dist.integrity`)]);
	const result = appendVerified(policyResult.policy, {
		tag: options.tag,
		kind: options.kind,
		sri: observed,
		runId: Number.isSafeInteger(options.runId) && options.runId > 0 ? options.runId : arm.runId,
		runAttempt: Number.isSafeInteger(options.runAttempt) && options.runAttempt > 0 ? options.runAttempt : arm.runAttempt,
	});
	if (!result.ok) return failResult(result.reasons);
	if (result.changed) writePolicy(options.out ?? options.policy, result.policy);
	return { ok: true, reasons: [], changed: result.changed, kind: options.kind, sri: observed, out: result.changed ? (options.out ?? options.policy) : null };
}

/**
 * `verify-artifact`：恢复时必须发送**原始封存字节**。本命令把待发文件与 arm.sri
 * （以及 sha256/字节数）逐项比对，任何不符即拒绝（不得重新构建再撞匹配）。
 */
/** 消费者通道名：npm publish 绝不允许直接写这些 tag（只能由显式 dist-tag add 移动）。 */
const CONSUMER_TAGS = Object.freeze(["app", "latest", "alpha", "rc"]);

/**
 * `assert-staging`（#220 收口）：发布前断言本次 `npm publish --tag` 只写 staging。
 * 任何消费者通道（app/latest/alpha/rc）或未知非 staging 名一律拒绝——workflow 在每次
 * npm publish 之前调用；直写消费者通道的 publish 视为缺陷。
 */
function cmdAssertStaging(options) {
	const tag = String(options.publishTag ?? "").trim();
	if (tag === "") return failResult([reason("publish-tag-missing", "assert-staging 需要 --publish-tag")]);
	if (CONSUMER_TAGS.includes(tag)) {
		return failResult([reason("publish-tag-consumer-forbidden", `publish tag=${tag} 是消费者通道：npm publish 只允许 staging，消费者通道必须由显式 dist-tag 在核验后移动`)]);
	}
	if (!/^[a-z0-9][a-z0-9._-]*-staging$/.test(tag)) {
		return failResult([reason("publish-tag-not-staging", `publish tag=${JSON.stringify(tag)} 不是 staging 名（应为 <name>-staging）`)]);
	}
	return { ok: true, reasons: [], publishTag: tag, verdict: "staging-only" };
}

function cmdVerifyArtifact(options) {
	const policyResult = loadPolicyFile(options.policy);
	if (!policyResult.ok) return policyResult;
	if (!["carrier", "plugin"].includes(options.kind)) return failResult([reason("arm-invalid", `--kind=${JSON.stringify(options.kind)}`)]);
	const intent = latestReleaseIntent(policyResult.policy, options.tag);
	if (!intent) return failResult([reason("release-intent-missing", String(options.tag))]);
	const sealed = sealedExpectation(intent, options.kind);
	if (sealed === null) {
		return failResult([reason("sealed-expectation-missing", `${options.tag} 没有 ${options.kind} 的封存期望（legacy 意图无法证明原件，禁止恢复）`)]);
	}
	const file = options.kind === "carrier" ? options.carrierFile : options.pluginFile;
	if (!file) return failResult([reason("arm-file-missing", "verify-artifact 需要 --carrier-file/--plugin-file")]);
	let facts;
	try {
		facts = artifactFacts(file);
	} catch (error) {
		return failResult([reason("artifact-unreadable", `${file}: ${String(error?.message ?? error)}`)]);
	}
	const reasons = [];
	if (facts.sri !== sealed.sri) reasons.push(reason("artifact-sri-mismatch", `file=${facts.sri} sealed=${sealed.sri}`));
	if (facts.sha256 !== sealed.sha256) reasons.push(reason("artifact-sha256-mismatch", `file=${facts.sha256} sealed=${sealed.sha256}`));
	if (facts.bytes !== sealed.bytes) reasons.push(reason("artifact-size-mismatch", `file=${facts.bytes} sealed=${sealed.bytes}`));
	if (reasons.length > 0) return failResult(reasons);
	return { ok: true, reasons: [], verdict: "matches-sealed-expectation", sealed: { kind: options.kind, sri: sealed.sri, bytes: sealed.bytes }, artifact: { sri: facts.sri, sha256: facts.sha256, bytes: facts.bytes } };
}

// ── #221 恢复证据与可信工具（R04 / R05 / R06）────────────────────────────────────
//
// 复审结论（review-220-s2lite P1-1）：单靠「arm 缺席」不能证明「插件未派发」——历史 tag
// 源码、OIDC、手工 npm publish 都没有撤权证据。R04 因此要求把**多源证据**一起作为恢复
// 前提：账本 arm + 完整 CI 历史（旧运行是否终止、是否有在途 run/attempt）+ registry 视图
// + 首封原件（90 天 artifact 未过期）+ 维护者「无额外人工发布」确认。
// 「插件未派发」仍只由 arm 账本证明；CI 历史里的 skipped 永远不作为「未派发」证据。

const RECOVERY_ACTIONS = Object.freeze(["resume-plugin", "converge", "terminate"]);

/** 恢复操作的受信工具提交：账本里 arm 记录的 toolsCommit（首发实际使用的工具）。 */
function trustedToolsCommit(intent) {
	for (const arm of armsOf(intent)) {
		if (typeof arm?.toolsCommit === "string" && /^[0-9a-f]{7,64}$/.test(arm.toolsCommit)) return arm.toolsCommit;
	}
	return null;
}

function readEvidenceFile(options) {
	if (typeof options.evidence !== "string" || options.evidence === "") {
		return { ok: false, reasons: [reason("recovery-evidence-missing", "恢复/终止必须提供 --evidence（release-recovery-evidence.mjs collect 的产物）")] };
	}
	try {
		const evidence = JSON.parse(fs.readFileSync(options.evidence, "utf8"));
		return { ok: true, evidence };
	} catch (error) {
		return { ok: false, reasons: [reason("recovery-evidence-unreadable", `${options.evidence}: ${String(error?.message ?? error)}`)] };
	}
}

/** 远端 tag 对象 OID（tag 不可变引用：把证据绑定到本次发布的提交）。 */
function remoteTagOid(adapters, tag) {
	let tags;
	try {
		tags = adapters.git.listRemoteTags("origin");
	} catch (error) {
		return { ok: false, reasons: [reason("git-metadata-unavailable", String(error?.message ?? error))] };
	}
	const entry = (Array.isArray(tags) ? tags : []).find((candidate) => candidate?.name === tag);
	if (!entry) return { ok: false, reasons: [reason("recovery-tag-not-found", `origin 上找不到 ${tag}`)] };
	if (!/^[0-9a-f]{40,64}$/.test(String(entry.sha ?? ""))) {
		return { ok: false, reasons: [reason("recovery-tag-oid-invalid", `${tag} sha=${JSON.stringify(entry.sha)}`)] };
	}
	return { ok: true, oid: entry.sha };
}

/** 校验恢复理由与维护者确认文本（只记录进账本，不进脚本）。 */
function requireAuditText(options, { field, code, min }) {
	const value = String(options[field] ?? "").trim();
	if (value.length < min || value.length > 200) {
		return { ok: false, reasons: [reason(code, `--${field.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)} 需要 ${min}-200 字符的明确文本`) ] };
	}
	if (/[\n\r]/.test(value)) return { ok: false, reasons: [reason(code, "不得包含换行")] };
	return { ok: true, value };
}

/**
 * 读取并校验恢复证据（R04 必做）。返回的 digest 是「同一份证据只能消费一次」的凭据；
 * permit 另用 **tag+runId+tagOid 的确定性字符串**，避免重新采集一次就让一次性失效。
 */
async function loadRecoveryEvidence({ options, intent, adapters, requireArtifact }) {
	const read = readEvidenceFile(options);
	if (!read.ok) return read;
	const evidence = read.evidence;
	// 首发 runId 优先取意图；旧账本意图可能只把 runId 写在 arm 上（arm 是写前账，同样是我们
	// 自己的写路径产物），两者都缺才拒绝。
	const originalRunId = Number.isSafeInteger(intent.runId) && intent.runId > 0
		? intent.runId
		: (latestArm(intent, "carrier")?.runId ?? latestArm(intent, "plugin")?.runId ?? null);
	if (!Number.isSafeInteger(originalRunId) || originalRunId <= 0) {
		return { ok: false, reasons: [reason("recovery-original-run-missing", `${options.tag} 的意图/arm 都没有记录首发 runId：无法绑定 CI 历史，按 legacy 走平台人工核销`)] };
	}
	const tagCheck = remoteTagOid(adapters, options.tag);
	if (!tagCheck.ok) return tagCheck;
	const ledgerTools = trustedToolsCommit(intent);
	if (typeof options.toolsRef === "string" && options.toolsRef !== "" && !/^[0-9a-f]{40}$/.test(options.toolsRef)) {
		return { ok: false, reasons: [reason("recovery-tools-untrusted", `--tools-ref=${JSON.stringify(options.toolsRef)} 必须是 40 位提交 SHA`)] };
	}
	// 信任锚：workflow 已把 tools_ref 绑定到 vars.RELEASE_TRUSTED_TOOLS_REF 或 dispatch 提交；
	// 这里只要求证据的采集工具版本与本命令一致。首发 arm.toolsCommit 与本次工具版本可能不同
	//（恢复工具通常比首发更新），因此它只作为审计信息输出，不作为放行条件。
	const expectedTools = (typeof options.toolsRef === "string" && options.toolsRef !== "") ? options.toolsRef : ledgerTools;
	const validation = validateRecoveryEvidence(evidence, {
		tag: options.tag,
		runId: originalRunId,
		tagOid: tagCheck.oid,
		toolsCommit: expectedTools,
		requireArtifact,
	});
	if (!validation.ok) return { ok: false, reasons: validation.reasons };
	return {
		ok: true,
		evidence,
		tagOid: tagCheck.oid,
		digest: evidence.digest,
		runId: evidence.run.runId,
		ledgerToolsCommit: ledgerTools,
		runAttempt: evidence.run.runAttempt ?? null,
		collectedAt: evidence.collectedAt,
		toolsCommit: evidence.collector.toolsCommit ?? null,
	};
}

/**
 * `--resume`（#220 S2-lite 必做 2 / #221 R04）：以 arm 账本判定「插件从未派发」，允许续跑同 tag。
 * 前置：插件 arm 不存在（absent）+ carrier 已 verified + carrier 可见且身份核验 +
 * 插件无 registry 正信号 + time 可读 + 无其它 open 意图。
 */
async function cmdResumeIntent(options, policyResult, parsedTag) {
	const operatorResult = requireOperator(options);
	if (!operatorResult.ok) return failResult(operatorResult.reasons);
	const intent = latestReleaseIntent(policyResult.policy, options.tag);
	if (!intent) return failResult([reason("release-intent-missing", String(options.tag))]);
	const ledgerCheck = assertLedgerTracked(intent);
	if (!ledgerCheck.ok) return failResult(ledgerCheck.reasons);
	if (!OPEN_INTENT_STATUSES.includes(intent.status)) {
		return failResult([reason("release-intent-conflict", `${options.tag} 已处于终态 ${intent.status}，无可续跑会话`)]);
	}
	const otherOpen = requireNoOtherOpenIntents(policyResult.policy, options.tag);
	if (otherOpen.length > 0) return failResult(otherOpen);
	if (parsedTag.pluginVersion !== intent.pluginVersion || `${parsedTag.pluginVersion}-app` !== intent.carrierVersion) {
		return failResult([reason("tag-version-mismatch", `tag=${parsedTag.pluginVersion} intent=${intent.pluginVersion}/${intent.carrierVersion}`)]);
	}
	const pluginState = armState(intent, "plugin");
	if (pluginState === "armed") {
		return failResult([reason("arm-unsettled", `${options.tag} 的 plugin 已有未核销 arm：可能有在途写，只能只读复核或人工核销`)]);
	}
	if (pluginState === "verified") {
		return failResult([reason("plugin-already-published", `${intent.pluginVersion} 已 verified：应走 published 收口，不是 resume`)]);
	}
	if (armState(intent, "carrier") !== "verified") {
		return failResult([reason("carrier-not-verified", `${intent.carrierVersion} 没有 verified 记录：先核 carrier 再续发插件`)]);
	}
	const carrierArm = latestArm(intent, "carrier");
	const packageName = readJson(path.join(options.root, "package.json")).name;
	const snapshot = await readRegistrySnapshot(options, packageName);
	if (!snapshot.ok) return failResult(snapshot.reasons);
	const timeCheck = requireTimeView(snapshot.times);
	if (!timeCheck.ok) return failResult(timeCheck.reasons);
	if (!snapshot.versions.includes(intent.carrierVersion)) {
		return failResult([reason("carrier-not-visible", `${intent.carrierVersion} 不可见：resume 只用于「carrier 已见、插件未发」`)]);
	}
	const identity = await verifyCarrierIdentity(snapshot.adapters, packageName, intent, intent.carrierVersion, carrierArm.sri);
	if (!identity.ok) return failResult(identity.reasons);
	const signal = pluginPositiveSignal(snapshot.versions, snapshot.times, intent.pluginVersion);
	if (signal !== null) {
		return failResult([reason("plugin-positive-signal", `插件 ${intent.pluginVersion} 在 registry ${signal} 中已有正信号：不得续发/重发`)]);
	}
	// #221 R04：续发不是「arm 缺席就放行」。必须同时满足：
	//   - 完整 CI 历史可读且旧运行终止、无在途 run/attempt（证据 bundle）；
	//   - 首封原件仍在 90 天保留期内（artifact 未过期）；
	//   - 维护者明确确认「没有额外人工发布」（该确认只留痕，不进入脚本）；
	//   - 恢复用的工具提交 == 账本里 arm 记录的发布工具提交。
	const reasonText = requireAuditText(options, { field: "reason", code: "recovery-reason-required", min: 10 });
	if (!reasonText.ok) return failResult(reasonText.reasons);
	const confirmText = requireAuditText(options, { field: "confirmNoManualPublish", code: "recovery-confirmation-required", min: 10 });
	if (!confirmText.ok) return failResult(confirmText.reasons);
	const evidenceCheck = await loadRecoveryEvidence({ options, intent, adapters: snapshot.adapters, requireArtifact: true });
	if (!evidenceCheck.ok) return failResult(evidenceCheck.reasons);
	const recovery = attachRecovery(policyResult.policy, {
		tag: options.tag,
		action: "resume",
		nextStatus: "submitted",
		evidence: {
			// permit 用 tag+run+tagOid 的确定性字符串：重新采集证据不会让「一次性」失效。
			permit: `resume:${options.tag}:${evidenceCheck.runId}:${evidenceCheck.tagOid}`,
			bundleDigest: evidenceCheck.digest,
			runId: evidenceCheck.runId,
			verdict: "carrier-verified-plugin-absent+evidence-terminal+artifact-sealed",
			collectedAt: evidenceCheck.collectedAt,
			operator: operatorResult.operator,
			headSha: evidenceCheck.tagOid,
			tagOid: evidenceCheck.tagOid,
			carrierArm: { eventId: carrierArm.eventId, sri: carrierArm.sri },
			ledgerToolsCommit: evidenceCheck.ledgerToolsCommit ?? null,
			toolsCommit: evidenceCheck.toolsCommit ?? null,
			reason: reasonText.value,
			confirm: confirmText.value,
			evidenceSource: "release-recovery-evidence",
		},
	});
	if (!recovery.ok) return failResult(recovery.reasons);
	writePolicy(options.out ?? options.policy, recovery.policy);
	return { ok: true, reasons: [], resumed: true, changed: true, recovery: recovery.recovery, out: options.out ?? options.policy };
}

/**
 * `--abandon`（#220 S2-lite）：carrier 已 verified、插件 arm 不存在、插件无正信号、time 可读
 * → 关闭为 failed（保留坐标、永久不可复用），解除全局阻断。
 */
async function cmdAbandonIntent(options, policyResult, parsedTag) {
	const operatorResult = requireOperator(options);
	if (!operatorResult.ok) return failResult(operatorResult.reasons);
	const intent = latestReleaseIntent(policyResult.policy, options.tag);
	if (!intent) return failResult([reason("release-intent-missing", String(options.tag))]);
	const ledgerCheck = assertLedgerTracked(intent);
	if (!ledgerCheck.ok) return failResult(ledgerCheck.reasons);
	if (!OPEN_INTENT_STATUSES.includes(intent.status)) {
		return failResult([reason("release-intent-conflict", `${options.tag} 已处于终态 ${intent.status}`)]);
	}
	const otherOpen = requireNoOtherOpenIntents(policyResult.policy, options.tag);
	if (otherOpen.length > 0) return failResult(otherOpen);
	if (parsedTag.pluginVersion !== intent.pluginVersion) {
		return failResult([reason("tag-version-mismatch", `tag=${parsedTag.pluginVersion} intent=${intent.pluginVersion}`)]);
	}
	const pluginState = armState(intent, "plugin");
	if (pluginState === "armed") return failResult([reason("arm-unsettled", `${options.tag} 的 plugin 有未核销 arm：不得释放`)]);
	if (pluginState === "verified") return failResult([reason("plugin-already-published", "插件已 verified：只能 published 收口")]);
	const carrierArm = latestArm(intent, "carrier");
	if (armState(intent, "carrier") !== "verified") {
		return failResult([reason("carrier-not-verified", `${intent.carrierVersion} 没有 verified 记录：abandon 只允许「carrier 已核验」的退休`)]);
	}
	const packageName = readJson(path.join(options.root, "package.json")).name;
	const snapshot = await readRegistrySnapshot(options, packageName);
	if (!snapshot.ok) return failResult(snapshot.reasons);
	const timeCheck = requireTimeView(snapshot.times);
	if (!timeCheck.ok) return failResult(timeCheck.reasons);
	if (!snapshot.versions.includes(intent.carrierVersion)) {
		return failResult([reason("carrier-not-visible", `${intent.carrierVersion} 不可见：carrier 未核验不得 abandon`)]);
	}
	const identity = await verifyCarrierIdentity(snapshot.adapters, packageName, intent, intent.carrierVersion, carrierArm.sri);
	if (!identity.ok) return failResult(identity.reasons);
	const signal = pluginPositiveSignal(snapshot.versions, snapshot.times, intent.pluginVersion);
	if (signal !== null) return failResult([reason("plugin-positive-signal", `插件 ${intent.pluginVersion} 在 registry ${signal} 中已有正信号：只能 published/converge`)]);
	// #221 R06：安全终止同样要独立证据 + 维护者确认（不能只看 arm 缺席就清槽）。
	const reasonText = requireAuditText(options, { field: "reason", code: "recovery-reason-required", min: 10 });
	if (!reasonText.ok) return failResult(reasonText.reasons);
	const confirmText = requireAuditText(options, { field: "confirmTerminate", code: "recovery-confirmation-required", min: 10 });
	if (!confirmText.ok) return failResult(confirmText.reasons);
	const evidenceCheck = await loadRecoveryEvidence({ options, intent, adapters: snapshot.adapters, requireArtifact: false });
	if (!evidenceCheck.ok) return failResult(evidenceCheck.reasons);
	const originalRunId = Number.isSafeInteger(intent.runId) && intent.runId > 0
		? intent.runId
		: (latestArm(intent, "carrier")?.runId ?? latestArm(intent, "plugin")?.runId ?? null);
	const permit = `terminate:${options.tag}:${originalRunId}:${evidenceCheck.tagOid}`;
	const existingHistory = Array.isArray(intent.recovery?.history) ? intent.recovery.history : [];
	if (existingHistory.some((entry) => entry?.permit === permit)) {
		return failResult([reason("recovery-already-consumed", `${options.tag} 的安全终止许可已被消费过（一次性）`)]);
	}
	const closed = closeRelease(policyResult.policy, {
		tag: options.tag,
		action: "abandon",
		operator: operatorResult.operator,
		carrierArm: { eventId: carrierArm.eventId, sri: carrierArm.sri },
		note: `terminated with evidence: ${reasonText.value} | confirm: ${confirmText.value} | evidence=${evidenceCheck.digest}`,
	});
	if (!closed.ok) return failResult(closed.reasons);
	writePolicy(options.out ?? options.policy, closed.policy);
	return { ok: true, reasons: [], abandoned: true, changed: true, status: "failed", out: options.out ?? options.policy };
}

/**
 * `--converge`（#221 R05）：双包已可见、身份已核验、但消费者指针落后或意图未结案时，
 * **只补结案/修落后指针**——本命令不发布任何制品，只往账本追加一次「收敛授权」（一次性）。
 * 之后由 workflow 移动 dist-tag（只前推）并 mark-intent published。
 */
async function cmdConvergeIntent(options, policyResult, parsedTag) {
	const operatorResult = requireOperator(options);
	if (!operatorResult.ok) return failResult(operatorResult.reasons);
	const reasonText = requireAuditText(options, { field: "reason", code: "recovery-reason-required", min: 10 });
	if (!reasonText.ok) return failResult(reasonText.reasons);
	const intent = latestReleaseIntent(policyResult.policy, options.tag);
	if (!intent) return failResult([reason("release-intent-missing", String(options.tag))]);
	const ledgerCheck = assertLedgerTracked(intent);
	if (!ledgerCheck.ok) return failResult(ledgerCheck.reasons);
	if (!OPEN_INTENT_STATUSES.includes(intent.status)) {
		return failResult([reason("release-intent-conflict", `${options.tag} 已处于终态 ${intent.status}：无可收敛会话`)]);
	}
	const otherOpen = requireNoOtherOpenIntents(policyResult.policy, options.tag);
	if (otherOpen.length > 0) return failResult(otherOpen);
	if (parsedTag.pluginVersion !== intent.pluginVersion || `${parsedTag.pluginVersion}-app` !== intent.carrierVersion) {
		return failResult([reason("tag-version-mismatch", `tag=${parsedTag.pluginVersion} intent=${intent.pluginVersion}/${intent.carrierVersion}`)]);
	}
	for (const kind of ["carrier", "plugin"]) {
		const state = armState(intent, kind);
		if (state === "armed") return failResult([reason("arm-unsettled", `${options.tag} 的 ${kind} 有未核销 arm：在途写未知，禁止收敛`)]);
		if (state !== "verified") return failResult([reason("arm-not-verified", `${options.tag} 的 ${kind} 未 verified：双包已见只能补标签/结案，但必须先有核销证据`)]);
	}
	const packageName = readJson(path.join(options.root, "package.json")).name;
	const snapshot = await readRegistrySnapshot(options, packageName);
	if (!snapshot.ok) return failResult(snapshot.reasons);
	const timeCheck = requireTimeView(snapshot.times);
	if (!timeCheck.ok) return failResult(timeCheck.reasons);
	if (!snapshot.versions.includes(intent.carrierVersion) || !snapshot.versions.includes(intent.pluginVersion)) {
		return failResult([reason("artifact-not-visible", "收敛要求双包同时在 registry 可见（否则属于恢复，不是收敛）")]);
	}
	const carrierArm = latestArm(intent, "carrier");
	const pluginArm = latestArm(intent, "plugin");
	const identity = await verifyCarrierIdentity(snapshot.adapters, packageName, intent, intent.carrierVersion, carrierArm.sri);
	if (!identity.ok) return failResult(identity.reasons);
	let pluginMetadata;
	try {
		pluginMetadata = snapshot.adapters.npm.viewVersion(packageName, intent.pluginVersion);
	} catch (error) {
		return failResult([reason("npm-metadata-unavailable", String(error?.message ?? error))]);
	}
	const observedPlugin = typeof pluginMetadata?.dist?.integrity === "string" ? pluginMetadata.dist.integrity : null;
	if (observedPlugin === null) return failResult([reason("artifact-identity-missing", `${intent.pluginVersion}: registry 未给出 dist.integrity`)]);
	if (observedPlugin !== pluginArm.sri) {
		return failResult([reason("arm-sri-mismatch", `plugin: registry=${observedPlugin} arm=${pluginArm.sri}`)]);
	}
	const tagCheck = remoteTagOid(snapshot.adapters, options.tag);
	if (!tagCheck.ok) return failResult(tagCheck.reasons);
	const originalRunId = Number.isSafeInteger(intent.runId) ? intent.runId : (latestArm(intent, "carrier")?.runId ?? latestArm(intent, "plugin")?.runId ?? null);
	const permit = `converge:${options.tag}:${originalRunId}:${tagCheck.oid}`;
	const history = Array.isArray(intent.recovery?.history) ? intent.recovery.history : [];
	if (history.some((entry) => entry?.permit === permit)) {
		return failResult([reason("recovery-already-consumed", `${options.tag} 的收敛授权已被消费过（一次性；新的异常需要新的授权）`)]);
	}
	const attached = attachRecovery(policyResult.policy, {
		tag: options.tag,
		action: "converge",
		evidence: {
			permit,
			runId: originalRunId,
			verdict: "fully-visible-identity-verified",
			collectedAt: new Date().toISOString(),
			operator: operatorResult.operator,
			headSha: tagCheck.oid,
			tagOid: tagCheck.oid,
			reason: reasonText.value,
			evidenceSource: "arm-ledger+registry",
		},
	});
	if (!attached.ok) return failResult(attached.reasons);
	writePolicy(options.out ?? options.policy, attached.policy);
	return { ok: true, reasons: [], converged: true, changed: true, status: intent.status, permit, tagOid: tagCheck.oid, out: options.out ?? options.policy };
}

/**
 * `recovery-plan`（#221 R04/R05/R06）：恢复 dispatch 的**唯一入口判定**。
 *
 * 只读（registry + 账本 + 证据文件），把「这次 dispatch 允许做什么」变成一条明确的 plan：
 *   - fresh / 无意图 / 非账本 / 终态 → 一律拒绝（恢复绝不执行 fresh）；
 *   - 部分发布 → 只有 resume-plugin（要证据）或 terminate（要证据）；
 *   - 双包已见 → 只有 converge（零 publish）；
 *   - 有任何在途 arm → 冻结拒绝。
 * 输出 GITHUB_ENV：RECOVERY_PLAN / RECOVERY_STATE / RECOVERY_ACTION / RECOVERY_TAG_OID。
 */
async function cmdRecoveryPlan(options) {
	const action = String(options.action ?? "").trim();
	if (!RECOVERY_ACTIONS.includes(action)) {
		return failResult([reason("recovery-action-invalid", `--action=${JSON.stringify(options.action)} 只接受 ${RECOVERY_ACTIONS.join("/")}`)]);
	}
	const policyResult = loadPolicyFile(options.policy);
	if (!policyResult.ok) return policyResult;
	const parsedTag = parseReleaseTag(options.tag);
	if (parsedTag === null) return failResult([reason("tag-version-invalid", String(options.tag))]);
	const intent = latestReleaseIntent(policyResult.policy, options.tag);
	if (!intent) return failResult([reason("recovery-intent-missing", `${options.tag} 没有发布意图：恢复不得执行 fresh 发布`)]);
	const ledgerCheck = assertLedgerTracked(intent);
	if (!ledgerCheck.ok) return failResult(ledgerCheck.reasons);
	if (!OPEN_INTENT_STATUSES.includes(intent.status)) {
		return failResult([reason("release-intent-conflict", `${options.tag} 已处于终态 ${intent.status}：同一 tag/版本不得复用，也不得重复恢复`)]);
	}
	const otherOpen = requireNoOtherOpenIntents(policyResult.policy, options.tag);
	if (otherOpen.length > 0) return failResult(otherOpen);
	if (parsedTag.pluginVersion !== intent.pluginVersion || `${parsedTag.pluginVersion}-app` !== intent.carrierVersion) {
		return failResult([reason("tag-version-mismatch", `tag=${parsedTag.pluginVersion} intent=${intent.pluginVersion}/${intent.carrierVersion}`)]);
	}
	// tag 数据 checkout 必须就是意图封存的那一版（不是别的分支/提交）。
	const identity = readLocalIdentity(options.root);
	if (!identity.ok) return failResult(identity.reasons);
	if (identity.pluginVersion !== intent.pluginVersion) {
		return failResult([reason("recovery-tag-data-mismatch", `tag 数据 package.json=${identity.pluginVersion} 期望=${intent.pluginVersion}`)]);
	}
	if (identity.pubspec === null || identity.pubspec.build !== intent.build) {
		return failResult([reason("recovery-tag-data-mismatch", `tag 数据 pubspec build=${JSON.stringify(identity.pubspec?.build)} 期望=${intent.build}`)]);
	}
	const packageName = identity.packageJson.name;
	const snapshot = await readRegistrySnapshot(options, packageName);
	if (!snapshot.ok) return failResult(snapshot.reasons);
	const timeCheck = requireTimeView(snapshot.times);
	if (!timeCheck.ok) return failResult(timeCheck.reasons);
	const pluginState = armState(intent, "plugin");
	const carrierState = armState(intent, "carrier");
	const state = classifyPublishState(
		snapshot.versions.includes(intent.pluginVersion),
		snapshot.versions.includes(intent.carrierVersion),
	);
	const pluginSignal = pluginPositiveSignal(snapshot.versions, snapshot.times, intent.pluginVersion);
	const tagCheck = remoteTagOid(snapshot.adapters, options.tag);
	if (!tagCheck.ok) return failResult(tagCheck.reasons);
	const baseReport = {
		action,
		tag: options.tag,
		state,
		carrierState,
		pluginState,
		pluginSignal,
		tagOid: tagCheck.oid,
		runId: intent.runId ?? latestArm(intent, "carrier")?.runId ?? null,
		armedKinds: [],
	};

	const writePlanEnv = (plan, report) => appendGitHubEnv(options.githubEnv, {
		RECOVERY_PLAN: plan,
		RECOVERY_STATE: report.state,
		RECOVERY_CARRIER_STATE: report.carrierState,
		RECOVERY_PLUGIN_STATE: report.pluginState,
		RECOVERY_ARMED_KINDS: (report.armedKinds ?? []).join(","),
		RECOVERY_TAG_OID: report.tagOid,
		RECOVERY_ORIGINAL_RUN_ID: report.runId,
	});

	/**
	 * #221 P1-1：已发布但「核销前被杀」的臂（armed）不是死锁——只要 registry 实测可见且
	 * `dist.integrity === arm.sri`，就可以按实测核销（record-verified）后再收敛。
	 * 这里只做**只读核验**；真正的 record-verified 由 workflow 在 converge 授权前执行。
	 * 任何不可见/身份不符/元数据不可读 → 仍然拒绝（冻结），与 resume/terminate 一致。
	 */
	const verifyArmedIdentity = async (kind) => {
		const arm = latestArm(intent, kind);
		const version = kind === "carrier" ? intent.carrierVersion : intent.pluginVersion;
		if (!snapshot.versions.includes(version)) {
			return { ok: false, reasons: [reason("arm-unsettled", `${kind} arm 未核销且 ${version} 在 registry 不可见：在途写未知，只能只读等待/人工核销`)] };
		}
		let metadata;
		try {
			metadata = snapshot.adapters.npm.viewVersion(packageName, version);
		} catch (error) {
			return { ok: false, reasons: [reason("npm-metadata-unavailable", String(error?.message ?? error))] };
		}
		const observed = typeof metadata?.dist?.integrity === "string" ? metadata.dist.integrity : null;
		if (observed === null) {
			return { ok: false, reasons: [reason("arm-unsettled", `${kind} arm 未核销且 registry 未给出 dist.integrity：无法证明在途写已落地`)] };
		}
		if (observed !== arm.sri) {
			return { ok: false, reasons: [reason("artifact-identity-mismatch", `${kind}: registry=${observed} arm=${arm.sri}：已发布字节与写前账不一致，禁止自动核销`)] };
		}
		return { ok: true, reasons: [], observed };
	};

	if (action === "converge") {
		if (state !== PUBLISH_STATES.FULLY_PUBLISHED) {
			return failResult([reason("recovery-not-fully-visible", `converge 只用于双包已可见（当前 state=${state}）；部分发布请用 resume-plugin/terminate`)], baseReport);
		}
		// #221 P1-1：carrier/plugin 任一端 armed（publish 成功但 record-verified 前被杀）时，
		// 只读证明「registry 已落地且字节 == arm.sri」即可先核销再收敛（零 publish）。
		const armedKinds = [];
		for (const kind of ["carrier", "plugin"]) {
			const stateOfKind = kind === "carrier" ? carrierState : pluginState;
			if (stateOfKind === "verified") continue;
			if (stateOfKind !== "armed") {
				return failResult([reason("arm-not-verified", `${kind} arm state=${stateOfKind}：双包已见但该臂没有可核销/已核销证据，禁止动标签`)], baseReport);
			}
			const identityCheck = await verifyArmedIdentity(kind);
			if (!identityCheck.ok) return failResult(identityCheck.reasons, baseReport);
			armedKinds.push(kind);
		}
		baseReport.armedKinds = armedKinds;
		writePlanEnv("converge", baseReport);
		return { ok: true, reasons: [], plan: "converge", ...baseReport };
	}

	if (action === "resume-plugin") {
		if (pluginState === "armed") {
			// #221 P1-1 的不对称是有意的：resume 会再发插件，armed 表示可能有在途写，
			// 绝不能在这里补发；插件已可见时走 converge（只补标签/结案）。
			return failResult([reason("arm-unsettled", `${options.tag} 的 plugin 有未核销 arm：在途写未知，只能只读等待/人工核销；若已双包可见请走 converge`)], baseReport);
		}
		if (state === PUBLISH_STATES.FULLY_PUBLISHED) {
			return failResult([reason("recovery-nothing-to-resume", "双包都已可见：不得再发插件，请用 converge 只补标签/结案")], baseReport);
		}
		if (state !== PUBLISH_STATES.PARTIAL_CARRIER) {
			return failResult([reason("recovery-not-partial-carrier", `resume-plugin 只用于「carrier 已见、插件未发」（当前 state=${state}）`)], baseReport);
		}
		if (carrierState !== "verified" && carrierState !== "armed") {
			return failResult([reason("carrier-not-published", `carrier arm state=${carrierState}：没有本会话的载体制品证据`)], baseReport);
		}
		if (pluginState !== "absent") {
			return failResult([reason("plugin-already-started", `plugin arm state=${pluginState}：插件可能已派发，只能人工核销`)], baseReport);
		}
		if (pluginSignal !== null) {
			return failResult([reason("plugin-positive-signal", `插件 ${intent.pluginVersion} 在 registry ${pluginSignal} 已有正信号：不得续发`)], baseReport);
		}
		if (carrierState === "armed") {
			// 原 run 在写 verified 前被杀：仅允许按 registry 实测 SRI 核销既有 arm（不新增 arm、
			// 不重发 carrier），并把核销结果持久推送。
			const carrierArm = latestArm(intent, "carrier");
			const identityCheck = await verifyCarrierIdentity(snapshot.adapters, packageName, intent, intent.carrierVersion, carrierArm.sri);
			if (!identityCheck.ok) return failResult(identityCheck.reasons, baseReport);
		}
		const evidenceCheck = await loadRecoveryEvidence({ options, intent, adapters: snapshot.adapters, requireArtifact: true });
		if (!evidenceCheck.ok) return failResult(evidenceCheck.reasons, baseReport);
		// 证据必须来自首发 run；同一 tag 的历史 run 里不能再有别的「可能写了插件」的 run。
		const foreignRuns = await (async () => {
			try {
				const runs = evidenceCheck.evidence.runsForTag ?? [];
				return runs.filter((entry) => Number(entry?.runId) !== Number(intent.runId));
			} catch {
				return [];
			}
		})();
		if (foreignRuns.length > 0) {
			// 同 tag 的其它 run 都属于重跑：它们若存在，说明「未派发」只能靠账本 + 旧运行终止共同证明，
			// 证据里已经要求所有 run completed；这里只记录数量，供人工复核（不阻断）。
			baseReport.sameTagRunCount = foreignRuns.length + 1;
		}
		writePlanEnv("resume-plugin", baseReport);
		return { ok: true, reasons: [], plan: "resume-plugin", evidenceDigest: evidenceCheck.digest, ...baseReport };
	}

	// terminate：carrier 已核验、插件从未派发，且证据证明旧运行终止/无在途/无额外人工发布。
	if (state === PUBLISH_STATES.FULLY_PUBLISHED) {
		return failResult([reason("release-visible-needs-converge", "双包已可见：不得终止，只能 converge 补标签/结案")], baseReport);
	}
	if (state !== PUBLISH_STATES.PARTIAL_CARRIER) {
		return failResult([reason("recovery-not-partial-carrier", `terminate 只用于「carrier 已见、插件未发」（当前 state=${state}）`)], baseReport);
	}
	if (carrierState !== "verified") return failResult([reason("carrier-not-verified", `carrier arm state=${carrierState}：终止要求 carrier 已核验`)], baseReport);
	if (pluginState === "armed") {
		return failResult([reason("arm-unsettled", `${options.tag} 的 plugin 有未核销 arm：在途写未知，禁止终止；若已双包可见请走 converge`)], baseReport);
	}
	if (pluginState !== "absent") return failResult([reason("plugin-already-started", `plugin arm state=${pluginState}：插件可能已派发，只能人工核销`)], baseReport);
	if (pluginSignal !== null) return failResult([reason("plugin-positive-signal", `插件 ${intent.pluginVersion} 在 registry ${pluginSignal} 已有正信号：只能 converge`)], baseReport);
	const evidenceCheck = await loadRecoveryEvidence({ options, intent, adapters: snapshot.adapters, requireArtifact: false });
	if (!evidenceCheck.ok) return failResult(evidenceCheck.reasons, baseReport);
	writePlanEnv("terminate", baseReport);
	return { ok: true, reasons: [], plan: "terminate", evidenceDigest: evidenceCheck.digest, ...baseReport };
}

/** manifest 封存坐标（可选；显式 --manifest 读失败必须阻断）。 */
function readManifestCoords(options, parsedTag, build) {
	const explicit = options.manifest !== null;
	const file = options.manifest ?? path.join(options.root, "dsh-mobile-app", "dist", "manifest.json");
	let manifest;
	try {
		manifest = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		if (explicit) return { ok: false, reasons: [reason("manifest-unreadable", `${file}: ${String(error?.message ?? error)}`)] };
		return { ok: true, coords: null, reasons: [] };
	}
	const reasons = [];
	const appVersion = manifest?.app?.version;
	const parsedApp = typeof appVersion === "string" ? parseAppVersion(appVersion) : null;
	if (parsedApp === null || parsedApp.build === null) {
		reasons.push(reason("manifest-app-version-invalid", `${JSON.stringify(appVersion)} 需要 X.Y.Z+N`));
	} else if (parsedApp.build !== build) {
		reasons.push(reason("build-manifest-mismatch", `manifest.app.version=${appVersion} 期望 ${parsedTag.core}+${build}`));
	}
	const pluginVersion = manifest?.plugin?.version;
	if (pluginVersion !== parsedTag.pluginVersion) {
		reasons.push(reason("plugin-version-mismatch", `manifest.plugin.version=${JSON.stringify(pluginVersion)} 期望=${parsedTag.pluginVersion}`));
	}
	const contentSha = manifest?.plugin?.contentSha256;
	if (typeof contentSha !== "string" || !/^[0-9a-f]{64}$/.test(contentSha)) {
		reasons.push(reason("manifest-plugin-content-sha256-invalid", JSON.stringify(contentSha)));
	}
	if (reasons.length > 0) return { ok: false, reasons };
	return { ok: true, coords: { appVersion, pluginContentSha256: contentSha }, reasons: [] };
}

/**
 * `record-intent`（普通路径）：发布前写 submitted 意图 + 封存坐标。
 * #220 S2-lite：同 tag 幂等只认「坐标 + 封存字节完全一致」；不再有无证据 --resume 捷径。
 */
async function cmdRecordIntent(options) {
	const policyResult = loadPolicyFile(options.policy);
	if (!policyResult.ok) return policyResult;
	const parsedTag = parseReleaseTag(options.tag);
	if (parsedTag === null) return failResult([reason("tag-version-invalid", String(options.tag))]);
	if ([options.abandon, options.resume, options.converge].filter(Boolean).length > 1) {
		return failResult([reason("recovery-action-conflict", "--resume / --abandon / --converge 互斥（每次 dispatch 只授权一类恢复动作）")]);
	}
	// 恢复/终止/收敛出口：各自独立、以 arm 账本 + 证据判定（都不创建新意图）。
	if (options.abandon) return cmdAbandonIntent(options, policyResult, parsedTag);
	if (options.resume) return cmdResumeIntent(options, policyResult, parsedTag);
	if (options.converge) return cmdConvergeIntent(options, policyResult, parsedTag);

	let build = options.build;
	if (!Number.isSafeInteger(build) || build <= 0) {
		const pubspec = parsePubspecVersion(fs.readFileSync(path.join(options.root, "dsh-mobile-app", "pubspec.yaml"), "utf8"));
		build = pubspec?.build ?? null;
	}
	if (!Number.isSafeInteger(build) || build <= 0) return failResult([reason("build-invalid", String(build))]);
	// 期望 integrity 必须由**产物字节**推导，不接受手填字符串（--integrity 仅作交叉核对）。
	if (!options.carrierFile) {
		if (options.integrity) {
			return failResult([reason("expected-integrity-not-derived", "拒绝手填 --integrity：期望 integrity 必须由 --carrier-file 的字节实算")]);
		}
		return failResult([reason("expected-integrity-missing", "record-intent 必须提供 --carrier-file（期望 integrity 由产物字节推导）")]);
	}
	let carrierFacts;
	try {
		carrierFacts = artifactFacts(options.carrierFile);
	} catch (error) {
		return failResult([reason("carrier-file-unreadable", `${options.carrierFile}: ${String(error?.message ?? error)}`)]);
	}
	const derivedIntegrity = carrierFacts.sri;
	if (options.integrity && options.integrity !== derivedIntegrity) {
		return failResult([reason("expected-integrity-mismatch", `--integrity=${options.integrity} 与 ${options.carrierFile} 实算=${derivedIntegrity} 不符`)]);
	}
	// #220 S2-lite 收口：首次发布就封存**双产物**期望（SRI/sha256/bytes）。恢复时
	// verify-artifact 对照这份期望，因此顺序是 verify → arm → publish（不再要求先有 arm）。
	if (!options.pluginFile) {
		return failResult([reason("sealed-plugin-missing", "record-intent 必须提供 --plugin-file（封存插件期望 SRI/sha256/bytes，恢复要对照原件）")]);
	}
	let pluginFacts;
	try {
		pluginFacts = artifactFacts(options.pluginFile);
	} catch (error) {
		return failResult([reason("plugin-file-unreadable", `${options.pluginFile}: ${String(error?.message ?? error)}`)]);
	}
	const otherOpen = requireNoOtherOpenIntents(policyResult.policy, options.tag);
	if (otherOpen.length > 0) return failResult(otherOpen);
	const manifestResult = readManifestCoords(options, parsedTag, build);
	if (!manifestResult.ok) return failResult(manifestResult.reasons);
	const intent = {
		tag: options.tag,
		pluginVersion: parsedTag.pluginVersion,
		carrierVersion: `${parsedTag.pluginVersion}-app`,
		build,
		integrity: derivedIntegrity,
		status: "submitted",
		// 账本标记：缺这个标记的旧意图一律 legacy（无 arms 证据，不可释放）。
		ledger: LEDGER_VERSION,
		sealed: {
			carrier: { sri: carrierFacts.sri, sha256: carrierFacts.sha256, bytes: carrierFacts.bytes },
			plugin: { sri: pluginFacts.sri, sha256: pluginFacts.sha256, bytes: pluginFacts.bytes },
		},
		...(manifestResult.coords ?? {}),
		...(Number.isSafeInteger(options.runId) && options.runId > 0 ? { runId: options.runId } : {}),
		...(Number.isSafeInteger(options.runAttempt) && options.runAttempt > 0 ? { runAttempt: options.runAttempt } : {}),
		...(typeof options.commit === "string" && /^[0-9a-f]{40}$/.test(options.commit) ? { commitSha: options.commit } : {}),
	};
	const validation = validateReleaseIntent(intent);
	if (!validation.ok) return failResult(validation.reasons);
	const result = applyReleaseIntent(policyResult.policy, intent);
	if (!result.ok) return failResult(result.reasons);
	if (result.changed) writePolicy(options.out ?? options.policy, result.policy);
	return {
		ok: true,
		reasons: [],
		changed: result.changed,
		intent: result.intent,
		out: result.changed ? (options.out ?? options.policy) : null,
	};
}

/** `mark-intent --status published`：以双端 verified arm + registry 实测收口，不接受手填。 */
async function cmdPublishedIntent(options, policyResult, intent) {
	if (!OPEN_INTENT_STATUSES.includes(intent.status)) {
		if (intent.status === "published") return { ok: true, reasons: [], changed: false, status: "published", out: null };
		return failResult([reason("release-intent-conflict", `${options.tag} 已处于终态 ${intent.status}`)]);
	}
	const otherOpen = requireNoOtherOpenIntents(policyResult.policy, options.tag);
	if (otherOpen.length > 0) return failResult(otherOpen);
	for (const kind of ["carrier", "plugin"]) {
		if (armState(intent, kind) !== "verified") {
			return failResult([reason("arm-not-verified", `${options.tag} 的 ${kind} 未 verified：不得结算 published`)]);
		}
	}
	const packageName = readJson(path.join(options.root, "package.json")).name;
	const snapshot = await readRegistrySnapshot(options, packageName);
	if (!snapshot.ok) return failResult(snapshot.reasons);
	const timeCheck = requireTimeView(snapshot.times);
	if (!timeCheck.ok) return failResult(timeCheck.reasons);
	const carrierArm = latestArm(intent, "carrier");
	const pluginArm = latestArm(intent, "plugin");
	const identity = await verifyCarrierIdentity(snapshot.adapters, packageName, intent, intent.carrierVersion, carrierArm.sri);
	if (!identity.ok) return failResult(identity.reasons);
	if (!snapshot.versions.includes(intent.pluginVersion)) {
		return failResult([reason("artifact-not-visible", `插件 ${intent.pluginVersion} 不在 versions 中`)]);
	}
	let pluginMetadata;
	try {
		pluginMetadata = snapshot.adapters.npm.viewVersion(packageName, intent.pluginVersion);
	} catch (error) {
		return failResult([reason("npm-metadata-unavailable", String(error?.message ?? error))]);
	}
	const observedPlugin = typeof pluginMetadata?.dist?.integrity === "string" ? pluginMetadata.dist.integrity : null;
	if (observedPlugin === null) return failResult([reason("artifact-identity-missing", `${intent.pluginVersion}: registry 未给出 dist.integrity`)]);
	if (observedPlugin !== pluginArm.sri) {
		return failResult([reason("arm-sri-mismatch", `plugin: registry=${observedPlugin} arm=${pluginArm.sri}`)]);
	}
	// 手填值只允许作为交叉核对，绝不覆盖实测。
	if (options.integrity && options.integrity !== identity.observedIntegrity) {
		return failResult([reason("integrity-flag-mismatch", `--integrity=${options.integrity} registry=${identity.observedIntegrity}`)]);
	}
	if (options.pluginIntegrity && options.pluginIntegrity !== observedPlugin) {
		return failResult([reason("integrity-flag-mismatch", `--plugin-integrity=${options.pluginIntegrity} registry=${observedPlugin}`)]);
	}
	// #220 收口：published 必须带通道收敛证据（复用 verify-readonly 的判定）。
	const parsedTag = parseReleaseTag(options.tag);
	let distTags;
	try {
		distTags = snapshot.adapters.npm.distTags(packageName);
	} catch (error) {
		return failResult([reason("npm-metadata-unavailable", String(error?.message ?? error))]);
	}
	const convergence = channelConvergence({
		tagKind: parsedTag?.kind ?? "stable",
		pluginVersion: intent.pluginVersion,
		channelTag: parsedTag?.kind ?? null,
		channelCurrent: distTags?.[parsedTag?.kind ?? ""] ?? null,
		latestCurrent: distTags?.latest ?? null,
	});
	if (!convergence.ok) return failResult(convergence.reasons);
	const appParsed = parseCarrierVersion(distTags?.app ?? "");
	if (appParsed === null) {
		return failResult([reason("app-pointer-not-carrier", `app=${JSON.stringify(distTags?.app ?? null)}：published 前 app 必须指向合法 carrier`)]);
	}
	if (compareSemver(appParsed.pluginVersion, intent.pluginVersion) < 0) {
		return failResult([reason("app-pointer-rolled-back", `app=${distTags.app} 早于 ${intent.pluginVersion}：通道未收敛`)]);
	}
	const marked = markReleaseIntent(policyResult.policy, {
		tag: options.tag,
		status: "published",
		note: options.note || "dist-tags verified",
		integrity: identity.observedIntegrity,
		pluginIntegrity: observedPlugin,
	});
	if (!marked.ok) return failResult(marked.reasons);
	if (marked.changed) writePolicy(options.out ?? options.policy, marked.policy);
	return { ok: true, reasons: [], changed: marked.changed, status: "published", out: marked.changed ? (options.out ?? options.policy) : null };
}

/**
 * `mark-intent --status failed`：释放型动作，必须与 resume/abandon 同等证据强度。
 * 只允许两种状态：① 双端 arm 都不存在且 registry 无任何正信号（确实从未发出）；
 * ② 双端都已 verified（已发布但通道未收敛的退休）。其余（一半在途/一半已发）指向 resume/abandon。
 */
async function cmdFailIntent(options, policyResult, intent) {
	const operatorResult = requireOperator(options);
	if (!operatorResult.ok) return failResult(operatorResult.reasons);
	if (!OPEN_INTENT_STATUSES.includes(intent.status)) {
		if (intent.status === "failed") return { ok: true, reasons: [], changed: false, status: "failed", out: null };
		return failResult([reason("release-intent-conflict", `${options.tag} 已处于终态 ${intent.status}`)]);
	}
	const ledgerCheck = assertLedgerTracked(intent);
	if (!ledgerCheck.ok) return failResult(ledgerCheck.reasons);
	const otherOpen = requireNoOtherOpenIntents(policyResult.policy, options.tag);
	if (otherOpen.length > 0) return failResult(otherOpen);
	for (const kind of ["carrier", "plugin"]) {
		if (armState(intent, kind) === "armed") {
			return failResult([reason("arm-unsettled", `${options.tag} 的 ${kind} 有未核销 arm：可能有在途写，不得 failed；请走 resume/abandon 或人工核销`)]);
		}
	}
	const packageName = readJson(path.join(options.root, "package.json")).name;
	const snapshot = await readRegistrySnapshot(options, packageName);
	if (!snapshot.ok) return failResult(snapshot.reasons);
	const timeCheck = requireTimeView(snapshot.times);
	if (!timeCheck.ok) return failResult(timeCheck.reasons);
	const carrierState = armState(intent, "carrier");
	const pluginState = armState(intent, "plugin");
	const carrierVisible = snapshot.versions.includes(intent.carrierVersion);
	const pluginVisible = snapshot.versions.includes(intent.pluginVersion);
	const carrierTime = snapshot.times.value.has(intent.carrierVersion);
	const pluginTime = snapshot.times.value.has(intent.pluginVersion);
	let action;
	if (carrierState === "absent" && pluginState === "absent") {
		if (carrierVisible || pluginVisible || carrierTime || pluginTime) {
			return failResult([reason("release-state-needs-recovery", "双端 arm 不存在但 registry 已有正信号：不得 failed，需人工核销或按 published 收口")]);
		}
		action = "fail";
	} else if (carrierState === "verified" && pluginState === "verified") {
		if (!carrierVisible || !pluginVisible) {
			return failResult([reason("release-state-needs-recovery", "双端已 verified 但当前不可见：不得 failed，先只读复核")]);
		}
		action = "fail";
	} else {
		return failResult([reason("release-state-needs-recovery", `当前 arm 状态 carrier=${carrierState} plugin=${pluginState}：部分发布只能走 --resume 或 --abandon`)]);
	}
	const closed = closeRelease(policyResult.policy, {
		tag: options.tag,
		action,
		operator: operatorResult.operator,
		note: options.note || "manual failed (arms prove both ends settled)",
	});
	if (!closed.ok) return failResult(closed.reasons);
	writePolicy(options.out ?? options.policy, closed.policy);
	return { ok: true, reasons: [], changed: true, status: "failed", out: options.out ?? options.policy };
}

async function cmdMarkIntent(options) {
	// #221 R06：mark-intent 不接受 --evidence。释放型动作只能走 record-intent --resume /
	// --abandon / --converge（各有独立授权与一次性许可），手写证据不能从这里开洞。
	if (typeof options.evidence === "string" && options.evidence !== "") {
		return failResult([reason("evidence-flag-not-accepted", "mark-intent 不接受 --evidence：释放型动作必须走 record-intent --resume/--abandon/--converge")]);
	}
	const policyResult = loadPolicyFile(options.policy);
	if (!policyResult.ok) return policyResult;
	const intent = latestReleaseIntent(policyResult.policy, options.tag);
	if (!intent) return failResult([reason("release-intent-missing", String(options.tag))]);
	if (!["unknown", "published", "failed"].includes(options.status)) {
		return failResult([reason("release-intent-status-invalid", String(options.status))]);
	}
	if (options.status === "failed") return cmdFailIntent(options, policyResult, intent);
	if (options.status === "published") return cmdPublishedIntent(options, policyResult, intent);
	const result = markReleaseIntent(policyResult.policy, {
		tag: options.tag,
		status: "unknown",
		note: options.note,
	});
	if (!result.ok) return failResult(result.reasons);
	if (result.changed) writePolicy(options.out ?? options.policy, result.policy);
	return { ok: true, reasons: [], changed: result.changed, status: "unknown", out: result.changed ? (options.out ?? options.policy) : null };
}


async function cmdVerifyTags(options) {
	const adapters = await loadAdapters({
		adaptersPath: options.adaptersPath,
		repoRoot: options.root,
		packageName: null,
		registry: options.registry,
	});
	let distTags;
	try {
		distTags = adapters.npm.distTags(readJson(path.join(options.root, "package.json")).name);
	} catch (error) {
		return failResult([reason("npm-metadata-unavailable", String(error?.message ?? error))]);
	}
	const result = verifyDistTagsAfterPublish({
		state: options.state,
		pluginTag: options.pluginTag,
		pluginVersion: options.pluginVersion,
		channelCurrent: distTags?.[options.pluginTag] ?? null,
		channelDecision: options.channelDecision ?? "move",
		channelBefore: options.channelBefore,
		candidateCarrierVersion: options.carrierVersion,
		appDecision: options.appDecision,
		appBefore: options.appBefore,
		appCurrent: distTags?.app ?? null,
		latestDecision: options.latestDecision,
		latestBefore: options.latestBefore,
		latestNow: distTags?.latest ?? null,
	});
	return { ...result, distTags };
}

/** 「人工/不确定」类 reason：对应设计 §5 的 manual/inconclusive 语义（CLI 进程码 2）。 */
const MANUAL_REASON_CODES = new Set([
	"intent-open-needs-resume",
	"channel-not-converged",
	"channel-invalid",
	"artifact-identity-missing",
	"carrier-integrity-mismatch",
	"plugin-integrity-mismatch",
	"plugin-identity-missing",
	"app-pointer-not-carrier",
	"app-pointer-rolled-back",
]);

async function cmdVerifyReadonly(options) {
	const policyResult = loadPolicyFile(options.policy);
	if (!policyResult.ok) return failResult(policyResult.reasons);
	const policy = policyResult.policy;
	const parsedTag = parseReleaseTag(options.tag);
	if (parsedTag === null) return failResult([reason("tag-version-invalid", String(options.tag))]);
	const pluginVersion = options.pluginVersion ?? parsedTag.pluginVersion;
	const carrierVersion = options.carrierVersion ?? `${pluginVersion}-app`;
	const packageName = readJson(path.join(options.root, "package.json")).name;
	const adapters = await loadAdapters({
		adaptersPath: options.adaptersPath,
		repoRoot: options.root,
		packageName,
		registry: options.registry,
	});
	let versions;
	try {
		versions = adapters.npm.listVersions(packageName);
	} catch (error) {
		return failResult([reason("npm-metadata-unavailable", String(error?.message ?? error))]);
	}
	const reasons = [];
	const pluginVisible = versions.includes(pluginVersion);
	const carrierVisible = versions.includes(carrierVersion);
	if (!pluginVisible) reasons.push(reason("plugin-version-missing", `${packageName}@${pluginVersion}`));
	if (!carrierVisible) reasons.push(reason("carrier-version-missing", `${packageName}@${carrierVersion}`));
	let carrierMetadata = null;
	try {
		carrierMetadata = adapters.npm.viewVersion(packageName, carrierVersion);
	} catch (error) {
		reasons.push(reason("npm-metadata-unavailable", String(error?.message ?? error)));
	}

	// #220 S1：只读诊断不得把「双可见但意图未结」报成成功（旧实现会只读 PASS，于是关闭
	// 意图的步骤永远没人做）。这里显式给出 stable reason，同时继续输出完整诊断。
	const tagIntent = latestReleaseIntent(policy, options.tag);
	const openIntent = tagIntent && OPEN_INTENT_STATUSES.includes(tagIntent.status) ? tagIntent : null;
	if (openIntent) {
		reasons.push(reason("intent-open-needs-resume", `${options.tag} 的发布意图仍是 ${openIntent.status}：可见 ≠ 已结，需按 §10.3 带证据关闭`));
	}
	const publishedIntent = tagIntent?.status === "published" ? tagIntent : null;
	// 缺证一律不结算：published 意图声称的 integrity 无法从 registry 观测时按身份缺失阻断。
	const observedIntegrity = typeof carrierMetadata?.dist?.integrity === "string" ? carrierMetadata.dist.integrity : null;
	if (publishedIntent?.integrity && observedIntegrity === null) {
		reasons.push(reason("artifact-identity-missing", `${carrierVersion}: registry 未给出 dist.integrity，无法核验已发布身份`));
	} else if (publishedIntent?.integrity && observedIntegrity !== publishedIntent.integrity) {
		reasons.push(reason("carrier-integrity-mismatch", `${carrierVersion}: registry=${observedIntegrity} intent=${publishedIntent.integrity}`));
	}
	// 插件身份同样要核：只有 carrier 的 integrity 不能证明双制品完成（#220 S1-3）。
	let pluginMetadata = null;
	try {
		pluginMetadata = adapters.npm.viewVersion(packageName, pluginVersion);
	} catch (error) {
		reasons.push(reason("npm-metadata-unavailable", String(error?.message ?? error)));
	}
	const observedPluginIntegrity = typeof pluginMetadata?.dist?.integrity === "string" ? pluginMetadata.dist.integrity : null;
	if (publishedIntent?.pluginIntegrity && observedPluginIntegrity === null) {
		reasons.push(reason("artifact-identity-missing", `${pluginVersion}: registry 未给出插件 dist.integrity，无法核验双制品身份`));
	} else if (publishedIntent?.pluginIntegrity && observedPluginIntegrity !== publishedIntent.pluginIntegrity) {
		reasons.push(reason("plugin-integrity-mismatch", `${pluginVersion}: registry=${observedPluginIntegrity} intent=${publishedIntent.pluginIntegrity}`));
	}

	const distTags = await (async () => {
		try {
			return adapters.npm.distTags(packageName);
		} catch (error) {
			reasons.push(reason("npm-metadata-unavailable", String(error?.message ?? error)));
			return {};
		}
	})();
	const appCurrent = distTags?.app ?? null;
	const candidatePlugin = parseCarrierVersion(carrierVersion)?.pluginVersion ?? null;
	if (candidatePlugin !== null) {
		const appParsed = parseCarrierVersion(appCurrent ?? "");
		if (appParsed === null) {
			reasons.push(reason("app-pointer-not-carrier", `app=${JSON.stringify(appCurrent)}`));
		} else if (compareSemver(appParsed.pluginVersion, candidatePlugin) < 0) {
			reasons.push(reason("app-pointer-rolled-back", `app=${appCurrent} 早于 ${candidatePlugin}`));
		}
	}

	// 通道收敛（docs §10.3 / R5）：只读判定也要看消费者通道是否至少追平本次候选。
	const convergence = channelConvergence({
		tagKind: parsedTag.kind,
		pluginVersion,
		channelTag: parsedTag.kind,
		channelCurrent: distTags?.[parsedTag.kind] ?? null,
		latestCurrent: distTags?.latest ?? null,
	});
	if (!convergence.ok) reasons.push(...convergence.reasons);

	const blockers = reasons.map((item) => item.code);
	const verdict = blockers.length === 0
		? "historical-readonly"
		: blockers.some((code) => MANUAL_REASON_CODES.has(code)) ? "manual" : "inconclusive";
	return {
		ok: reasons.length === 0,
		reasons,
		manual: verdict === "manual",
		verdict,
		readonly: true,
		nextAction: verdict === "manual"
			? "只读诊断到此为止（本命令零写入）：按 docs/10-release.md §10.3 关闭意图/修复通道后再重跑；禁止重新发布、禁止删 tag"
			: null,
		diagnosis: {
			tag: options.tag,
			pluginVersion,
			carrierVersion,
			pluginVisible,
			carrierVisible,
			observedIntegrity,
			observedPluginIntegrity,
			intentStatus: tagIntent?.status ?? null,
			appCurrent,
			channel: convergence.channel,
			channelCurrent: convergence.current,
		},
		distTags,
	};
}

/**
 * `wait-visible`（#221 R03）：发布请求已发出后，**只读**等待该制品可见。
 *
 * 关键语义：
 *   - 等待起点是 `--requested-at`（publish 请求发出的时刻），不是命令启动时刻；
 *   - 每制品独立 60 分钟，但不得越过本次发布 run 的总预算（含构建）；
 *   - 超时返回 `release-visibility-unknown`（进程码 1），调用方必须把意图保留为
 *     unknown 并阻断；**本命令没有任何发布/标签写入路径**。
 */
async function cmdWaitVisible(options) {
	const version = String(options.version ?? "").trim();
	if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/.test(version)) {
		return failResult([reason("visibility-version-invalid", `--version=${JSON.stringify(options.version)} 需要 X.Y.Z[-pre]（carrier 再加 -app）`)]);
	}
	const waitMinutes = Number.isSafeInteger(options.waitMinutes) && options.waitMinutes > 0
		? options.waitMinutes
		: DEFAULT_ARTIFACT_WAIT_MINUTES;
	const budgetMinutes = Number.isSafeInteger(options.budgetMinutes) && options.budgetMinutes > 0
		? options.budgetMinutes
		: DEFAULT_TOTAL_BUDGET_MINUTES;
	const intervalMs = (Number.isSafeInteger(options.intervalSeconds) && options.intervalSeconds > 0
		? options.intervalSeconds
		: DEFAULT_POLL_INTERVAL_SECONDS) * 1000;
	const plan = visibilityPlan({
		requestedAt: options.requestedAt,
		waitMinutes,
		budgetStartedAt: options.budgetStartedAt,
		budgetMinutes,
	});
	if (!plan.ok) return failResult(plan.reasons, { verdict: "unknown", readonly: true });
	const planReport = {
		requestedAt: new Date(plan.requestedAtMs).toISOString(),
		waitMinutes: plan.waitMinutes,
		budgetStartedAt: plan.budgetStartedAtMs === null ? null : new Date(plan.budgetStartedAtMs).toISOString(),
		budgetMinutes: plan.budgetMinutes,
		deadline: new Date(plan.deadlineMs).toISOString(),
		binding: plan.binding,
	};
	if (plan.expired) {
		return failResult(
			[reason("release-visibility-unknown", `等待截止（${plan.binding === "budget" ? "总预算" : "单制品 60 分钟"}）在请求后已用尽：${version} 结果未知；保留 unknown 阻断，不得重发`)],
			{ verdict: "unknown", readonly: true, version, binding: plan.binding, deadline: planReport },
		);
	}
	let packageName = options.packageName;
	if (typeof packageName !== "string" || packageName === "") {
		try {
			packageName = readJson(path.join(options.root, "package.json")).name;
		} catch (error) {
			return failResult([reason("package-name-missing", `${options.root}/package.json: ${String(error?.message ?? error)}`)]);
		}
	}
	const adapters = await loadAdapters({
		adaptersPath: options.adaptersPath,
		repoRoot: options.root,
		packageName,
		registry: options.registry,
	});
	const poll = await pollVisibility({
		deadlineMs: plan.deadlineMs,
		intervalMs,
		// 只读取样：listVersions（`npm view <pkg> versions`）。适配器没有 publish 原语。
		isVisible: () => {
			const versions = adapters.npm.listVersions(packageName);
			return Array.isArray(versions) && versions.includes(version);
		},
	});
	const report = {
		version,
		packageName,
		readonly: true,
		attempts: poll.attempts,
		waitedMs: poll.waitedMs,
		deadline: planReport.deadline,
		binding: plan.binding,
		...(poll.lastError === null ? {} : { lastError: poll.lastError }),
	};
	if (!poll.visible) {
		const reasons = poll.reason === null
			? [reason("release-visibility-unknown", `${version} 不可见；按 unknown 阻断`)]
			: [poll.reason];
		return failResult(reasons, { verdict: "unknown", ...report });
	}
	return { ok: true, reasons: [], verdict: "visible", ...report };
}

/**
 * m8：发布产物必须与 tag 的 build 完全一致（在写发布意图/发布之前断言）。
 * 断言 manifest.app.version = <core>+<BUILD>、manifest.plugin.version = 插件版本、
 * carrier 记录版本 = <plugin>-app、carrier 内嵌清单与 dist 清单的 app/plugin 版本一致。
 */
async function cmdVerifyPackage(options) {
	const root = options.root ?? REPO_ROOT;
	const distDir = options.dist ?? path.join(root, "dsh-mobile-app", "dist");
	const reasons = [];
	const readJson = (file) => {
		try {
			return JSON.parse(fs.readFileSync(file, "utf8"));
		} catch (error) {
			reasons.push(reason("package-manifest-missing", `${file}: ${String(error?.message ?? error)}`));
			return null;
		}
	};
	const manifest = readJson(path.join(distDir, "manifest.json"));
	const carrier = readJson(path.join(distDir, "app-carrier.json"));
	if (manifest === null || carrier === null) return { ok: false, reasons };

	const pluginVersion = options.pluginVersion ?? null;
	const carrierVersion = options.carrierVersion ?? (pluginVersion ? `${pluginVersion}-app` : null);
	const build = Number.isSafeInteger(options.build) ? options.build : null;
	if (pluginVersion === null || carrierVersion === null || build === null) {
		reasons.push(reason("verify-package-argument-missing", "需要 --plugin-version/--carrier-version/--build"));
		return { ok: false, reasons };
	}
	const expectedAppVersion = `${pluginVersion.split("-")[0]}+${build}`;
	const manifestAppVersion = manifest?.app?.version;
	if (manifestAppVersion !== expectedAppVersion) {
		reasons.push(reason("build-manifest-mismatch", `manifest.app.version=${JSON.stringify(manifestAppVersion)} 期望=${expectedAppVersion}`));
	}
	const manifestPluginVersion = manifest?.plugin?.version;
	if (manifestPluginVersion !== pluginVersion) {
		reasons.push(reason("plugin-version-mismatch", `manifest.plugin.version=${JSON.stringify(manifestPluginVersion)} 期望=${pluginVersion}`));
	}
	const carrierRecordVersion = carrier?.version;
	if (carrierRecordVersion !== carrierVersion) {
		reasons.push(reason("carrier-version-mismatch", `app-carrier.version=${JSON.stringify(carrierRecordVersion)} 期望=${carrierVersion}`));
	}
	const embeddedAppVersion = carrier?.manifest?.app?.version;
	if (embeddedAppVersion !== manifestAppVersion) {
		reasons.push(reason("build-manifest-mismatch", `carrier.manifest.app.version=${JSON.stringify(embeddedAppVersion)} != manifest.app.version=${JSON.stringify(manifestAppVersion)}`));
	}
	const embeddedPluginVersion = carrier?.manifest?.plugin?.version;
	if (embeddedPluginVersion !== manifestPluginVersion) {
		reasons.push(reason("plugin-version-mismatch", `carrier.manifest.plugin.version=${JSON.stringify(embeddedPluginVersion)} != manifest.plugin.version=${JSON.stringify(manifestPluginVersion)}`));
	}
	return {
		ok: reasons.length === 0,
		reasons,
		dist: distDir,
		pluginVersion,
		carrierVersion,
		build,
		appVersion: expectedAppVersion,
	};
}

function printHuman(command, result) {
	if (!result.ok) {
		for (const item of result.reasons ?? []) console.log(`FAIL ${item.code} (${item.detail})`);
		console.log(`REASONS: ${(result.reasons ?? []).map((item) => item.code).join(",")}`);
		if (result.verdict) console.log(`VERDICT: ${result.verdict}`);
		if (result.nextAction) console.log(`NEXT: ${result.nextAction}`);
		console.log(`RESULT: ${result.manual ? "MANUAL" : "FAIL"}`);
		return;
	}
	if (command === "prepare") {
		console.log(`tag=${result.tag} kind=${result.tagKind} plugin=${result.pluginVersion} app=${result.core}+${result.build}`);
		console.log(`state=${result.state} watermark=${result.watermark} frontier=${result.frontier}`);
		console.log(`app=${result.appCurrent ?? "<unset>"} -> ${result.appDecision} (${result.appDecisionReason})`);
		console.log(`latest=${result.latestBefore ?? "<unset>"} -> ${result.latestDecision} (${result.latestDecisionReason})`);
		console.log(`channel=${result.channelCurrent ?? "<unset>"} -> ${result.channelDecision} (${result.channelDecisionReason})`);
		if (result.leftoverIntent) {
			console.log(`WARNING leftover-intent: ${result.leftoverIntent.tag} status=${result.leftoverIntent.status}；发布已完成但意图未关闭，需按 docs/10-release.md §10.3 人工恢复。`);
		}
	} else if (command === "record-arm") {
		console.log(`arm ${result.arm?.kind} recorded: sri=${result.arm?.sri ?? "<none>"} eventId=${result.arm?.eventId ?? "<none>"} changed=${result.changed}`);
	} else if (command === "record-verified") {
		console.log(`verified ${result.kind}: sri=${result.sri ?? "<none>"} changed=${result.changed}`);
	} else if (command === "verify-artifact") {
		console.log(`artifact matches sealed expectation (${result.sealed?.kind} ${result.sealed?.sri})`);
	} else if (command === "assert-staging") {
		console.log(`publish tag OK (staging-only): ${result.publishTag}`);
	} else if (command === "verify-package") {
		console.log(`packaged artifacts OK: ${result.pluginVersion} / ${result.carrierVersion} / App ${result.appVersion}`);
	} else if (command === "verify-tags") {
		console.log(`dist-tags=${JSON.stringify(result.distTags ?? {})}`);
	} else if (command === "verify-readonly") {
		console.log(`read-only verification ok; verdict=${result.verdict ?? "historical-readonly"}; dist-tags=${JSON.stringify(result.distTags ?? {})}`);
	} else if (command === "recovery-plan") {
		console.log(`recovery plan=${result.plan} state=${result.state} carrier=${result.carrierState} plugin=${result.pluginState} tagOid=${result.tagOid}${result.evidenceDigest ? ` evidence=${result.evidenceDigest}` : ""}`);
	} else if (command === "wait-visible") {
		console.log(`${result.version} visible on ${result.packageName} (read-only; attempts=${result.attempts}, waited=${result.waitedMs}ms, deadline=${result.deadline}, binding=${result.binding})`);
	} else {
		console.log(`${command}: changed=${result.changed ?? false}`);
	}
	console.log("RESULT: PASS");
}

async function main(argv) {
	let options;
	try {
		options = parseArgs(argv);
	} catch (error) {
		console.error(`FAIL release-gate-cli-invalid: ${String(error?.message ?? error)}`);
		console.error(USAGE);
		return 2;
	}
	if (options.help || options.command === "" || options.command === "--help") { console.log(USAGE); return 0; }

	let result;
	try {
		switch (options.command) {
			case "prepare": result = await cmdPrepare(options); break;
			case "record-intent": result = await cmdRecordIntent(options); break;
			case "record-arm": result = await cmdRecordArm(options); break;
			case "record-verified": result = await cmdRecordVerified(options); break;
			case "verify-artifact": result = cmdVerifyArtifact(options); break;
			case "assert-staging": result = cmdAssertStaging(options); break;
			case "mark-intent": result = await cmdMarkIntent(options); break;
			case "verify-tags": result = await cmdVerifyTags(options); break;
			case "verify-readonly": result = await cmdVerifyReadonly(options); break;
			case "wait-visible": result = await cmdWaitVisible(options); break;
			case "recovery-plan": result = await cmdRecoveryPlan(options); break;
			case "verify-package": result = await cmdVerifyPackage(options); break;
			default: throw new Error(`未知子命令: ${options.command}`);
		}
	} catch (error) {
		result = failResult([reason("release-gate-crashed", String(error?.stack ?? error))]);
	}
	if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	else printHuman(options.command, result);
	// 设计 §5 的建议进程码：0=可证结论（不等于发布成功）、2=manual/inconclusive、1=调用/基础设施错误。
	return result.ok ? 0 : (result.manual ? 2 : 1);
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) : false;
if (invoked) {
	main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
		console.error(`FAIL release-gate-crashed: ${String(error?.stack ?? error)}`);
		process.exit(1);
	});
}
