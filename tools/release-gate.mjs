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
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fileIntegrity, loadAdapters, parsePubspecVersion, readPublishedCarriers } from "./lib/release-adapters.mjs";
import { VERDICTS, readEvidenceBundle } from "./release-run-evidence.mjs";
import { exactCarrierAliasChecks, pluginPublishTag } from "../dsh-mobile-app/tools/lib/release-checks.mjs";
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
	serializeBuildPolicy,
	validateReleaseIntent,
	verifyDistTagsAfterPublish,
} from "./lib/release-policy.mjs";

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TOOLS_DIR, "..");

const USAGE = `用法:
  node tools/release-gate.mjs prepare --tag vX.Y.Z[-pre] --policy FILE [--root DIR]
        [--registry URL] [--adapters MODULE] [--github-env FILE] [--json]
  node tools/release-gate.mjs record-intent --policy FILE --tag vX.Y.Z[-pre] [--build N]
        --carrier-file FILE [--integrity sha512-...（仅作交叉核对）] [--manifest FILE]
        [--run-id N] [--run-attempt N]
        [--resume --evidence RUN_EVIDENCE.json --operator NAME]   # 一次性恢复出口（carrier 已见/插件未发）
        [--abandon --evidence RUN_EVIDENCE.json --operator NAME]  # 一次性放弃出口（关闭为 failed，改发新版本）
        [--allow-fixture-evidence（仅复盘/测试）] [--root DIR] [--out FILE] [--json]
  node tools/release-gate.mjs mark-intent --policy FILE --tag vX.Y.Z[-pre]
        --status unknown|published|failed [--note TEXT] [--integrity sha512-...]
        [--plugin-integrity sha512-...] [--evidence FILE] [--out FILE] [--json]
        （published 必须同时给 --integrity 与 --plugin-integrity；failed 必须 --evidence，
         schema 见 docs/10-release.md §10.3）
  node tools/release-gate.mjs verify-tags --root DIR [--registry URL] [--adapters MODULE] [--json]
        --plugin-version V --carrier-version V-app --plugin-tag TAG --state STATE
        [--app-decision move|keep] [--app-before V] [--latest-before V] [--latest-decision move|keep]
        [--channel-decision move|keep|staging] [--channel-before V]
  node tools/release-gate.mjs verify-package --root DIR [--dist DIR] --plugin-version V
        --carrier-version V-app --build N [--json]
  node tools/release-gate.mjs verify-readonly --policy FILE --tag v... --plugin-version V
        --carrier-version V-app [--root DIR] [--registry URL] [--adapters MODULE] [--json]`;

function parseArgs(argv) {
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
		evidence: null,
		pluginIntegrity: null,
		carrierFile: null,
		manifest: null,
		runId: null,
		runAttempt: null,
		abandon: false,
		allowFixtureEvidence: false,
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
			case "--evidence": options.evidence = path.resolve(take(++index)); break;
			case "--plugin-integrity": options.pluginIntegrity = take(++index); break;
			case "--carrier-file": options.carrierFile = path.resolve(take(++index)); break;
			case "--manifest": options.manifest = path.resolve(take(++index)); break;
			case "--run-id": options.runId = Number.parseInt(take(++index), 10); break;
			case "--run-attempt": options.runAttempt = Number.parseInt(take(++index), 10); break;
			case "--abandon": options.abandon = true; break;
			case "--operator": options.operator = take(++index); break;
			case "--allow-fixture-evidence": options.allowFixtureEvidence = true; break;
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
export async function gatePrepare({ adapters, root = REPO_ROOT, tag, policy, packageName = null } = {}) {
	const reasons = [];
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
		// 只读成功，于是关闭意图的步骤被永久跳过、后续发布被静默卡住）。这里必须显式阻断，
		// 把恢复动作交给 docs/10-release.md §10.3（带证据的 mark-intent + 推送 release-meta）。
		if (openTagIntent) {
			const lastIntent = openTagIntent;
			leftoverIntent = lastIntent;
			return failResult(
				[reason("intent-open-needs-resume", `${tag} 的插件与载体都已可见，但发布意图仍是 ${lastIntent.status}；不得按「已完成重跑」跳过关闭步骤`)],
				{
					state,
					pluginVisible,
					carrierVisible,
					leftoverIntent,
					nextAction: "按 docs/10-release.md §10.3 用 registry 实测 integrity 执行 mark-intent --status published（或带证据 --status failed）并推送 release-meta；禁止重新发布/删 tag",
				},
			);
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
	if (state === PUBLISH_STATES.PARTIAL_CARRIER) {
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
		channelDecision = { action: "keep", reason: "fully-published-readonly" };
	} else {
		channelDecision = channelDistTagDecision(pluginVersion, channelCurrent);
		if (channelDecision.action === "manual") {
			return failResult([reason("channel-invalid", `${channelDecision.reason}: ${pluginTag}=${JSON.stringify(channelCurrent)}`)]);
		}
	}

	// #220 S1：只读重跑必须把「通道是否收敛」纳入判定。双可见 + 意图已结但消费者通道
	// 落后于本次候选时不得报成功——否则通道失败会被只读 PASS 掩盖（R5）。
	let convergenceReport = null;
	if (state === PUBLISH_STATES.FULLY_PUBLISHED) {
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
		pluginEvidence: state === PUBLISH_STATES.PARTIAL_CARRIER ? "clear-to-resume-plugin" : "not-applicable",
		leftoverIntent,
		policy,
	};
}

function gatePrepareEnv(result) {
	// 稳定版 latest 不回退、或 alpha/rc channel 不比候选新时，不能直接 `npm publish --tag <channel>`
	// （那会无条件移动 channel），改用临时 staging tag 发布，再由显式 dist-tag 步骤按决策前进。
	const stableKeep = result.tagKind === "stable" && result.latestDecision === "keep";
	const channelStaging = result.tagKind !== "stable" && result.channelDecision === "staging";
	const stagingTag = stableKeep ? "release-staging" : `${result.pluginTag}-staging`;
	return {
		TAG: result.tag,
		TAG_KIND: result.tagKind,
		PLUGIN_VERSION: result.pluginVersion,
		PLUGIN_TAG: result.pluginTag,
		PLUGIN_PUBLISH_TAG: stableKeep || channelStaging ? stagingTag : result.pluginTag,
		PLUGIN_STAGING_TAG: stagingTag,
		CARRIER_PUBLISH_TAG: result.appDecision === "move" ? "app" : "app-staging",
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
	});
	if (result.ok) appendGitHubEnv(options.githubEnv, gatePrepareEnv(result));
	return result;
}

/** #220 S1.5 恢复出口：读取并校验 run 证据 bundle（--resume/--abandon 共用前置）。 */
function loadExitEvidence(options) {
	if (!options.evidence) {
		return { ok: false, reasons: [reason("evidence-required", "--resume/--abandon 必须提供 --evidence（GitHub 发布 run 证据 bundle）")] };
	}
	const read = readEvidenceBundle(options.evidence);
	if (!read.ok) return { ok: false, reasons: read.reasons };
	const bundle = read.bundle;
	const reasons = [];
	// 证据来源：只认 GitHub 权威接口采集的 bundle。fixture 产物必须显式放行（复盘/测试），
	// 生产出口默认拒绝——它证明不了「run 真的存在过」。
	if (bundle.evidenceSource !== "gh-api" && !options.allowFixtureEvidence) {
		reasons.push(reason("evidence-source-not-authoritative", `evidenceSource=${bundle.evidenceSource}：出口只接受 gh api 采集证据（复盘/测试需显式 --allow-fixture-evidence）`));
	}
	if (bundle.verdict !== VERDICTS.NOT_DISPATCHED) {
		reasons.push(reason("evidence-verdict-not-not-dispatched", `verdict=${bundle.verdict}：插件请求可能已发出或不可判定，禁止 --resume/--abandon`));
	}
	if (bundle.tag !== options.tag) reasons.push(reason("evidence-tag-mismatch", `bundle.tag=${bundle.tag} 期望=${options.tag}`));
	const operator = String(options.operator ?? process.env.GITHUB_ACTOR ?? "").trim();
	if (operator === "" || operator.length > 120) {
		reasons.push(reason("operator-required", "恢复出口必须记录 operator（--operator 或 GITHUB_ACTOR，≤120 字符）"));
	}
	if (reasons.length > 0) return { ok: false, reasons };
	return { ok: true, reasons: [], bundle, operator };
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
 * 已发布 carrier 的身份核验（#220 S1.5）：字节 integrity、App 版本、内容标识三项都必须
 * 与**意图里封存的期望**一致；任何一项缺证都不允许继续。
 */
async function verifyCarrierIdentity(adapters, packageName, intent, carrierVersion) {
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
	} else if (typeof intent.integrity !== "string" || intent.integrity === "") {
		reasons.push(reason("carrier-identity-incomplete", "意图未记录期望 integrity"));
	} else if (observedIntegrity !== intent.integrity) {
		reasons.push(reason("artifact-identity-mismatch", `${carrierVersion}: registry=${observedIntegrity} 期望=${intent.integrity}`));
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
	return { ok: reasons.length === 0, reasons };
}

/** 证据 bundle 的 expected 坐标必须与意图一致（防止拿另一次发布的证据解锁本次 tag）。 */
function evidenceCoordinateReasons(bundle, intent) {
	const expected = bundle.expected ?? {};
	const reasons = [];
	for (const key of ["pluginVersion", "carrierVersion", "build"]) {
		const value = expected[key];
		if (value === null || value === undefined) continue;
		if (String(value) !== String(intent[key])) {
			reasons.push(reason("evidence-coordinate-mismatch", `bundle.${key}=${value} intent.${key}=${intent[key]}`));
		}
	}
	return reasons;
}

/**
 * `--resume`（一次性恢复出口，#220 S1.5）：仅当 run 证据证明「插件步骤从未开始」、
 * 已发布 carrier 身份与意图期望一致、registry 没有插件正信号时，才允许续跑同 tag 的
 * 剩余插件发布。消耗记录（bundle 摘要 + runId + verdict + operator）写入 intent.recovery。
 */
async function cmdResumeIntent(options, policyResult, parsedTag) {
	const evidenceResult = loadExitEvidence(options);
	if (!evidenceResult.ok) return failResult(evidenceResult.reasons);
	const bundle = evidenceResult.bundle;
	const intent = latestReleaseIntent(policyResult.policy, options.tag);
	if (!intent) return failResult([reason("release-intent-missing", String(options.tag))]);
	if (!OPEN_INTENT_STATUSES.includes(intent.status)) {
		return failResult([reason("release-intent-conflict", `${options.tag} 已处于终态 ${intent.status}，无可续跑会话`)]);
	}
	const coordReasons = evidenceCoordinateReasons(bundle, intent);
	if (coordReasons.length > 0) return failResult(coordReasons);
	if (parsedTag.pluginVersion !== intent.pluginVersion || `${parsedTag.pluginVersion}-app` !== intent.carrierVersion) {
		return failResult([reason("tag-version-mismatch", `tag=${parsedTag.pluginVersion} intent=${intent.pluginVersion}/${intent.carrierVersion}`)]);
	}
	const packageName = readJson(path.join(options.root, "package.json")).name;
	const snapshot = await readRegistrySnapshot(options, packageName);
	if (!snapshot.ok) return failResult(snapshot.reasons);
	if (!snapshot.versions.includes(intent.carrierVersion)) {
		return failResult([reason("carrier-not-visible", `${intent.carrierVersion} 不在 registry versions 中：--resume 只用于「carrier 已见、插件未发」`)]);
	}
	const identity = await verifyCarrierIdentity(snapshot.adapters, packageName, intent, intent.carrierVersion);
	if (!identity.ok) return failResult(identity.reasons);
	const signal = pluginPositiveSignal(snapshot.versions, snapshot.times, intent.pluginVersion);
	if (signal !== null) {
		return failResult([reason("plugin-positive-signal", `插件 ${intent.pluginVersion} 在 registry ${signal} 中已有正信号：不得续发/重发`)]);
	}
	const summary = { ...evidenceSummaryOf(bundle), operator: evidenceResult.operator };
	// resume 同时把意图从 unknown 归位为 submitted（证据已证明插件未发、carrier 已核身份），
	// 否则 prepare 仍会因 unknown 阻断，恢复路径等于没有出口。
	const recovery = attachRecovery(policyResult.policy, { tag: options.tag, action: "resume", evidence: summary, nextStatus: "submitted" });
	if (!recovery.ok) return failResult(recovery.reasons);
	const out = options.out ?? options.policy;
	fs.writeFileSync(out, serializeBuildPolicy(recovery.policy), "utf8");
	return { ok: true, reasons: [], resumed: true, changed: true, recovery: recovery.recovery, evidence: summary, out };
}

/**
 * `--abandon`（一次性放弃出口，#220 S1.5）：证据同样要求「插件步骤从未开始」；
 * 把意图关闭为 failed（带 run 证据），从而释放同 tag 之外的后续分配（同 tag 本身仍不可复用）。
 */
async function cmdAbandonIntent(options, policyResult, parsedTag) {
	const evidenceResult = loadExitEvidence(options);
	if (!evidenceResult.ok) return failResult(evidenceResult.reasons);
	const bundle = evidenceResult.bundle;
	const intent = latestReleaseIntent(policyResult.policy, options.tag);
	if (!intent) return failResult([reason("release-intent-missing", String(options.tag))]);
	if (!OPEN_INTENT_STATUSES.includes(intent.status)) {
		return failResult([reason("release-intent-conflict", `${options.tag} 已处于终态 ${intent.status}`)]);
	}
	const coordReasons = evidenceCoordinateReasons(bundle, intent);
	if (coordReasons.length > 0) return failResult(coordReasons);
	const packageName = readJson(path.join(options.root, "package.json")).name;
	const snapshot = await readRegistrySnapshot(options, packageName);
	if (!snapshot.ok) return failResult(snapshot.reasons);
	const signal = pluginPositiveSignal(snapshot.versions, snapshot.times, intent.pluginVersion);
	if (signal !== null) {
		return failResult([reason("plugin-positive-signal", `插件 ${intent.pluginVersion} 在 registry ${signal} 中已有正信号：只能走 published，不能 abandon`)]);
	}
	const carrierVisible = snapshot.versions.includes(intent.carrierVersion);
	if (carrierVisible) {
		// carrier 已可见时，失败结案也必须先证明「可见的字节就是封存期望」——否则是身份冲突。
		const identity = await verifyCarrierIdentity(snapshot.adapters, packageName, intent, intent.carrierVersion);
		if (!identity.ok) return failResult(identity.reasons);
	}
	const evidence = {
		schema: 1,
		kind: "run-plugin-not-dispatched",
		observedAt: bundle.collectedAt,
		operator: evidenceResult.operator,
		authority: `GitHub Actions ${bundle.repo} run ${bundle.runId}`,
		registry: { carrierVisible, pluginVisible: false },
		runEvidence: {
			bundleDigest: bundle.digest,
			verdict: bundle.verdict,
			runId: bundle.runId,
			repo: bundle.repo,
			headSha: bundle.headSha,
			tagCommitOid: bundle.tagCommitOid,
			evidenceSource: bundle.evidenceSource,
			collectedAt: bundle.collectedAt,
		},
	};
	const marked = markReleaseIntent(policyResult.policy, {
		tag: options.tag,
		status: "failed",
		note: `abandon: plugin-not-dispatched (run ${bundle.runId})`,
		evidence,
	});
	if (!marked.ok) return failResult(marked.reasons);
	const recovery = attachRecovery(marked.policy, {
		tag: options.tag,
		action: "abandon",
		evidence: { ...evidenceSummaryOf(bundle), operator: evidenceResult.operator },
		allowTerminal: true,
	});
	if (!recovery.ok) return failResult(recovery.reasons);
	const out = options.out ?? options.policy;
	fs.writeFileSync(out, serializeBuildPolicy(recovery.policy), "utf8");
	return { ok: true, reasons: [], abandoned: true, changed: true, status: "failed", recovery: recovery.recovery, out };
}

/** 证据 bundle → recovery 记录字段（不含原始响应）。 */
function evidenceSummaryOf(bundle) {
	return {
		runId: bundle.runId,
		runAttempt: bundle.runAttempt ?? null,
		repo: bundle.repo,
		verdict: bundle.verdict,
		collectedAt: bundle.collectedAt,
		headSha: bundle.headSha,
		evidenceSource: bundle.evidenceSource,
		bundleDigest: bundle.digest,
	};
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

async function cmdRecordIntent(options) {
	const policyResult = loadPolicyFile(options.policy);
	if (!policyResult.ok) return policyResult;
	const parsedTag = parseReleaseTag(options.tag);
	if (parsedTag === null) return failResult([reason("tag-version-invalid", String(options.tag))]);
	// #220 S1.5：恢复/放弃是**独立、需要证据**的出口，不创建也不改写意图身份。
	if (options.abandon && options.resume) return failResult([reason("recovery-action-conflict", "--abandon 与 --resume 互斥")]);
	if (options.abandon) return cmdAbandonIntent(options, policyResult, parsedTag);
	if (options.resume) return cmdResumeIntent(options, policyResult, parsedTag);

	let build = options.build;
	if (!Number.isSafeInteger(build) || build <= 0) {
		const pubspec = parsePubspecVersion(fs.readFileSync(path.join(options.root, "dsh-mobile-app", "pubspec.yaml"), "utf8"));
		build = pubspec?.build ?? null;
	}
	if (!Number.isSafeInteger(build) || build <= 0) return failResult([reason("build-invalid", String(build))]);
	// #220 S1-6：期望 integrity 必须由**产物字节**推导，不接受手填字符串。
	// 手填 expected 等于允许把「另一次构建/别人给的哈希」写进账本，后续一切身份校验都会
	// 顺着错期望做判断。--integrity 仅在同时给 --carrier-file 时作为交叉核对。
	if (!options.carrierFile) {
		if (options.integrity) {
			return failResult([reason("expected-integrity-not-derived", "拒绝手填 --integrity：期望 integrity 必须由 --carrier-file 的字节实算")]);
		}
		return failResult([reason("expected-integrity-missing", "record-intent 必须提供 --carrier-file（期望 integrity 由产物字节推导）")]);
	}
	let derivedIntegrity;
	try {
		derivedIntegrity = fileIntegrity(options.carrierFile);
	} catch (error) {
		return failResult([reason("carrier-file-unreadable", `${options.carrierFile}: ${String(error?.message ?? error)}`)]);
	}
	if (options.integrity && options.integrity !== derivedIntegrity) {
		return failResult([reason("expected-integrity-mismatch", `--integrity=${options.integrity} 与 ${options.carrierFile} 实算=${derivedIntegrity} 不符`)]);
	}
	const manifestResult = readManifestCoords(options, parsedTag, build);
	if (!manifestResult.ok) return failResult(manifestResult.reasons);
	const intent = {
		tag: options.tag,
		pluginVersion: parsedTag.pluginVersion,
		carrierVersion: `${parsedTag.pluginVersion}-app`,
		build,
		integrity: derivedIntegrity,
		status: "submitted",
		...(manifestResult.coords ?? {}),
		...(Number.isSafeInteger(options.runId) && options.runId > 0 ? { runId: options.runId } : {}),
		...(Number.isSafeInteger(options.runAttempt) && options.runAttempt > 0 ? { runAttempt: options.runAttempt } : {}),
	};
	const validation = validateReleaseIntent(intent);
	if (!validation.ok) return failResult(validation.reasons);
	// #220 S1.5：同 tag 的幂等只认「坐标与 integrity 完全一致」；不再有「无证据 --resume 直接
	// 复用 open intent」的捷径（该捷径等于免证据续发同 tag）。
	const result = applyReleaseIntent(policyResult.policy, intent);
	if (!result.ok) return failResult(result.reasons);
	if (result.changed) {
		fs.writeFileSync(options.out ?? options.policy, serializeBuildPolicy(result.policy), "utf8");
	}
	return {
		ok: true,
		reasons: [],
		changed: result.changed,
		intent: result.intent,
		out: result.changed ? (options.out ?? options.policy) : null,
	};
}

function cmdMarkIntent(options) {
	const policyResult = loadPolicyFile(options.policy);
	if (!policyResult.ok) return policyResult;
	let evidence = null;
	if (options.evidence) {
		try {
			evidence = JSON.parse(fs.readFileSync(options.evidence, "utf8"));
		} catch (error) {
			return failResult([reason("manual-evidence-unreadable", `${options.evidence}: ${String(error?.message ?? error)}`)]);
		}
	}
	const result = markReleaseIntent(policyResult.policy, {
		tag: options.tag,
		status: options.status,
		note: options.note,
		integrity: options.integrity ?? null,
		pluginIntegrity: options.pluginIntegrity ?? null,
		evidence,
	});
	if (!result.ok) return failResult(result.reasons);
	if (result.changed) fs.writeFileSync(options.out ?? options.policy, serializeBuildPolicy(result.policy), "utf8");
	const intent = [...(result.policy?.intents ?? [])].reverse().find((entry) => entry.tag === options.tag) ?? null;
	return {
		ok: true,
		reasons: [],
		changed: result.changed,
		status: options.status,
		integrity: intent?.integrity ?? null,
		pluginIntegrity: intent?.pluginIntegrity ?? null,
		failedEvidence: intent?.failedEvidence ?? null,
		out: result.changed ? (options.out ?? options.policy) : null,
	};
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
	} else if (command === "verify-package") {
		console.log(`packaged artifacts OK: ${result.pluginVersion} / ${result.carrierVersion} / App ${result.appVersion}`);
	} else if (command === "verify-tags") {
		console.log(`dist-tags=${JSON.stringify(result.distTags ?? {})}`);
	} else if (command === "verify-readonly") {
		console.log(`read-only verification ok; verdict=${result.verdict ?? "historical-readonly"}; dist-tags=${JSON.stringify(result.distTags ?? {})}`);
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
			case "mark-intent": result = cmdMarkIntent(options); break;
			case "verify-tags": result = await cmdVerifyTags(options); break;
			case "verify-readonly": result = await cmdVerifyReadonly(options); break;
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
