#!/usr/bin/env node
// 迟到可见复核（GitLab issue #219 P2-2 / docs/10-release.md §10.3）。
//
// 背景：carrier 体积大时 `npm publish` 返回 0 但 registry 可见性可能延迟 40 分钟以上。
// 发布窗口超时后意图被标记 unknown 并阻断后续发布；本脚本用**只读**证据把 unknown
// 收敛为确定结论，避免人工凭印象改台账：
//
//   - 读 registry：`npm view <pkg> versions` / `time` / `<pkg>@<version> dist.integrity`；
//   - 插件 + carrier 均可见且 integrity 与意图记录一致 → published；
//   - 只有 carrier 可见 → carrier-published（半发布，可走 record-intent --resume 续跑）；
//   - 都不可见、`time` 也读不到版本条目 → failed（确认从未接受）；
//   - `time` 已有版本条目但版本不可见 → 证据不足，稍后重试（**不判 failed**）。
//
// 默认**只读**：不改台账、不发布、不移动 dist-tag。只有显式 `--write` 才写回 policy
// 文件（`--out` 或 `--policy`）；推送 release-meta 仍由人工按 §10.3 授权执行。
//
// 退出码：
//   0 结论明确（published / carrier-published / failed；无论是否 --write）
//   1 需要人工处理（意图不是 unknown、registry 读取失败、插件先于载体可见等）
//   2 证据不足（inconclusive：已接受未收敛 / time 不可读），稍后再跑
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAdapters } from "./lib/release-adapters.mjs";
import {
	markReleaseIntent,
	parseBuildPolicy,
	parseReleaseTag,
	reconcileUnknownReleaseIntent,
	reason,
	serializeBuildPolicy,
} from "./lib/release-policy.mjs";

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TOOLS_DIR, "..");
const DEFINITE_CONCLUSIONS = ["published", "carrier-published", "failed"];

const USAGE = `用法:
  node tools/recheck-release-intent.mjs --policy FILE --tag vX.Y.Z[-pre]
        [--root DIR] [--registry URL] [--adapters MODULE]
        [--rejection-code CODE --rejection-log FILE] [--write] [--out FILE] [--json]

只读复核 registry（versions + time + dist.integrity），把 --tag 的 unknown 发布意图
收敛为 published / carrier-published / failed。默认不写台账；--write 才写回文件。
退出码：0 结论明确；1 需要人工处理；2 证据不足（稍后重试）。`;

function parseArgs(argv) {
	const options = {
		policy: null,
		tag: null,
		root: REPO_ROOT,
		registry: process.env.DSH_RELEASE_REGISTRY ?? null,
		adaptersPath: null,
		write: false,
		out: null,
		json: false,
		rejectionCode: null,
		rejectionLog: null,
	};
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		const take = () => argv[++index];
		switch (arg) {
			case "--policy": options.policy = path.resolve(take()); break;
			case "--tag": options.tag = take(); break;
			case "--root": options.root = path.resolve(take()); break;
			case "--registry": options.registry = take(); break;
			case "--adapters": options.adaptersPath = take(); break;
			case "--write": options.write = true; break;
			case "--rejection-code": options.rejectionCode = take() ?? null; break;
			case "--rejection-log": options.rejectionLog = take() ?? null; break;
			case "--out": options.out = path.resolve(take()); break;
			case "--json": options.json = true; break;
			case "--help": case "-h": options.help = true; break;
			default: throw new Error(`未知参数: ${arg}`);
		}
	}
	return options;
}

function loadPolicy(file) {
	let text;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		return { ok: false, reasons: [reason("release-meta-missing", `${file}: ${String(error?.message ?? error)}`)] };
	}
	const parsed = parseBuildPolicy(text);
	return parsed.ok
		? { ok: true, policy: parsed.policy, text }
		: { ok: false, reasons: parsed.reasons };
}

function latestIntentForTag(policy, tag) {
	return [...(Array.isArray(policy?.intents) ? policy.intents : [])].reverse().find((intent) => intent.tag === tag) ?? null;
}

function packageNameFromRoot(root) {
	try {
		const value = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
		return typeof value.name === "string" && value.name !== "" ? value.name : null;
	} catch {
		return null;
	}
}

function exitCodeFor(result) {
	if (DEFINITE_CONCLUSIONS.includes(result.conclusion)) return 0;
	return result.conclusion === "inconclusive" ? 2 : 1;
}

function printHuman(result) {
	console.log(`tag=${result.tag} intent=${result.currentStatus}`);
	console.log(`plugin=${result.pluginVersion} visible=${result.pluginVisible ? "yes" : "no"} time=${result.visibility?.plugin ?? "<unknown>"}`);
	console.log(`carrier=${result.carrierVersion} visible=${result.carrierVisible ? "yes" : "no"} time=${result.visibility?.carrier ?? "<unknown>"}`);
	if (result.integrity) console.log(`carrier.integrity=${result.integrity}`);
	console.log(`conclusion=${result.conclusion}${result.markStatus ? ` mark-status=${result.markStatus}` : ""}`);
	for (const item of result.reasons ?? []) console.log(`NOTE ${item.code}: ${item.detail}`);
	console.log(`WROTE=${result.wrote ? result.out : "no"}`);
	if (result.hint) console.log(`HINT: ${result.hint}`);
	console.log(`RESULT: ${String(result.conclusion).toUpperCase()}`);
}

async function main(argv) {
	let options;
	try {
		options = parseArgs(argv);
	} catch (error) {
		console.error(`FAIL recheck-cli-invalid: ${String(error?.message ?? error)}`);
		console.error(USAGE);
		return 1;
	}
	if (options.help) {
		console.log(USAGE);
		return 0;
	}
	if (!options.policy || !options.tag) {
		console.error("FAIL recheck-argument-missing: 需要 --policy 与 --tag");
		console.error(USAGE);
		return 1;
	}
	if (parseReleaseTag(options.tag) === null) {
		const result = { ok: false, conclusion: "manual", reasons: [reason("tag-version-invalid", String(options.tag))] };
		process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : "RESULT: MANUAL\n");
		return 1;
	}

	const policyResult = loadPolicy(options.policy);
	if (!policyResult.ok) {
		const result = { ok: false, conclusion: "manual", reasons: policyResult.reasons };
		process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : "RESULT: MANUAL\n");
		return 1;
	}
	const intent = latestIntentForTag(policyResult.policy, options.tag);
	if (intent === null) {
		const result = { ok: false, conclusion: "manual", reasons: [reason("release-intent-missing", String(options.tag))] };
		process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : "RESULT: MANUAL\n");
		return 1;
	}

	const packageName = packageNameFromRoot(options.root);
	if (packageName === null) {
		const result = { ok: false, conclusion: "manual", reasons: [reason("package-json-invalid", options.root)] };
		process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : "RESULT: MANUAL\n");
		return 1;
	}

	let adapters;
	try {
		adapters = await loadAdapters({
			adaptersPath: options.adaptersPath,
			repoRoot: options.root,
			packageName,
			registry: options.registry,
		});
	} catch (error) {
		const result = { ok: false, conclusion: "manual", reasons: [reason("release-adapters-invalid", String(error?.message ?? error))] };
		process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : "RESULT: MANUAL\n");
		return 1;
	}

	let versions;
	try {
		versions = adapters.npm.listVersions(packageName);
	} catch (error) {
		const result = { ok: false, conclusion: "manual", reasons: [reason("npm-metadata-unavailable", String(error?.message ?? error))] };
		process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : "RESULT: MANUAL\n");
		return 1;
	}
	let versionTimes = null;
	const warnings = [];
	try {
		versionTimes = adapters.npm.versionTimes(packageName);
	} catch (error) {
		// time 不可读时仍可能凭 versions 得出结论；否则由 reconcile 返回 inconclusive。
		warnings.push(reason("npm-time-unavailable", String(error?.message ?? error)));
	}
	let carrierIntegrity = null;
	if (versions.includes(intent.carrierVersion)) {
		try {
			const metadata = adapters.npm.viewVersion(packageName, intent.carrierVersion);
			carrierIntegrity = typeof metadata?.dist?.integrity === "string" ? metadata.dist.integrity : null;
		} catch (error) {
			warnings.push(reason("npm-metadata-unavailable", `${intent.carrierVersion}: ${String(error?.message ?? error)}`));
		}
	}

	// R4：拒绝码必须配合可核验日志证据；仅人工字符串不构成 definitive 证据。
	let rejectionEvidence = null;
	if (options.rejectionCode) {
		if (!options.rejectionLog) {
			warnings.push(reason("release-rejection-evidence-missing", `code=${options.rejectionCode} 未提供 --rejection-log`));
		} else {
			try {
				const text = fs.readFileSync(path.resolve(options.rejectionLog), "utf8");
				if (text.includes(options.rejectionCode)) {
					rejectionEvidence = `log:${path.resolve(options.rejectionLog)}:sha256:${crypto.createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
				} else {
					warnings.push(reason("release-rejection-evidence-mismatch", `日志中未找到 code=${options.rejectionCode}`));
				}
			} catch (error) {
				warnings.push(reason("release-rejection-evidence-unreadable", String(error?.message ?? error)));
			}
		}
	}
	const reconciled = reconcileUnknownReleaseIntent({
		intent,
		visibleVersions: versions,
		carrierIntegrity,
		versionTimes,
		rejectionCode: options.rejectionCode,
		rejectionEvidence,
	});
	const result = {
		ok: reconciled.ok,
		conclusion: reconciled.conclusion,
		tag: options.tag,
		currentStatus: intent.status,
		pluginVersion: intent.pluginVersion,
		carrierVersion: intent.carrierVersion,
		pluginVisible: reconciled.pluginVisible,
		carrierVisible: reconciled.carrierVisible,
		visibility: reconciled.visibility,
		integrity: reconciled.integrity,
		markStatus: reconciled.markStatus,
		wrote: null,
		out: null,
		reasons: [...reconciled.reasons, ...warnings],
	};
	if (!DEFINITE_CONCLUSIONS.includes(result.conclusion)) {
		result.hint = result.conclusion === "inconclusive"
			? "无法判定：保持 unknown（不写台账），请等待 registry 收敛后重试，或由人工核对后按 §10.3 显式恢复。"
			: "需要人工处理：保持 unknown（不写台账），先核对 registry/发布日志。";
	}

	if (DEFINITE_CONCLUSIONS.includes(result.conclusion) && options.write) {
		const noteCodes = (result.reasons ?? []).map((item) => item.code).join(",");
		const note = `recheck: ${result.conclusion}${noteCodes ? ` (${noteCodes})` : ""}`;
		const marked = markReleaseIntent(policyResult.policy, {
			tag: options.tag,
			status: result.markStatus,
			note,
			integrity: result.integrity ?? null,
		});
		if (!marked.ok) {
			const failed = { ...result, ok: false, conclusion: "manual", reasons: [...result.reasons, ...marked.reasons] };
			process.stdout.write(options.json ? `${JSON.stringify(failed, null, 2)}\n` : "RESULT: MANUAL\n");
			return 1;
		}
		const out = options.out ?? options.policy;
		if (marked.changed) fs.writeFileSync(out, serializeBuildPolicy(marked.policy), "utf8");
		result.wrote = marked.changed;
		result.out = out;
	}

	if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	else printHuman(result);
	return exitCodeFor(result);
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) : false;
if (invoked) {
	main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
		console.error(`FAIL recheck-crashed: ${String(error?.stack ?? error)}`);
		process.exit(1);
	});
}
