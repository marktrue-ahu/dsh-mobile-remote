#!/usr/bin/env node
// 发布工作流的**日志脱敏与结构化错误**（#220 S1-5）。
//
// 背景：npm publish 的原始输出可能带凭据——URL userinfo（`https://user:pass@host`）、
// `.npmrc` 形式的 `//registry.npmjs.org/:_authToken=...`、`_auth=` / `_password=`、
// `Authorization: Basic/Bearer ...`、`x-access-token:`，以及 runner 的临时路径和
// `~/.npm/_logs/...` 调试日志位置。CI 里**不得** tail/上传原始日志，也不得把日志片段
// 拼进错误消息；只允许输出白名单错误码 + 结构化字段。
//
// 本模块是纯函数（零网络、零文件），供 workflow 的失败分支与测试共用：
//   - sanitizeReleaseText(text)：把已知凭据形状与 runner 路径替换成占位符；
//   - npmErrorCodeFromLog(text)：只从 `npm error code <X>` 行取**白名单形状**的码；
//   - classifyPublishFailure(text)：码 → rejected | conflict | unknown（白名单）。
//
// CLI（供 workflow 调用，只打印白名单值，绝不打印日志原文）：
//   node tools/release/lib/release-log.mjs npm-code --log FILE
//   node tools/release/lib/release-log.mjs classify --log FILE [--format env|json]
//   node tools/release/lib/release-log.mjs sanitize --log FILE     # 仅供本机调试，CI 不使用
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 允许出现在 CI 输出里的 npm 错误码形状（白名单正则，而非黑名单）。 */
export const NPM_CODE_RE = /^E[A-Z0-9]{2,9}$/;

/** 「请求被明确拒绝、没有接受发布请求」的 npm 码（与 workflow 的 rejected 分支一致）。 */
export const REJECTED_NPM_CODES = Object.freeze(["E401", "E402", "E403", "E404", "E413", "E422", "EOTP", "ENEEDAUTH"]);
/** 「staged/冲突，需要轮询可见性，绝不重发」的 npm 码。 */
export const CONFLICT_NPM_CODES = Object.freeze(["E409"]);

const PLACEHOLDER = "***";

/** 凭据/路径脱敏规则（按顺序反复应用，直到不再变化）。 */
const REDACTION_RULES = [
	// ANSI 颜色控制符
	[/\u001b\[[0-9;]*m/g, ""],
	// URL userinfo：scheme://user:pass@host → scheme://***@host
	[/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, `$1${PLACEHOLDER}@`],
	// .npmrc 形式：//host/:_authToken=...、_auth=...、_password=...（= 或 : 均可）
	[/\b(_authToken|_auth|_password)\s*[=:]\s*\S+/gi, `$1=${PLACEHOLDER}`],
	// Authorization 头：Basic/Bearer + token
	[/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${PLACEHOLDER}`],
	[/\b(x-access-token)\s*[=:]\s*\S+/gi, `$1=${PLACEHOLDER}`],
	// npm / GitHub token 本体
	[/\bnpm_[A-Za-z0-9]{20,}\b/g, `npm_${PLACEHOLDER}`],
	[/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, `gh_${PLACEHOLDER}`],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, `github_pat_${PLACEHOLDER}`],
	// runner / 临时 / npm 调试日志路径（不泄露主机布局与日志位置）
	[/\/(?:root|home\/[^/\s]+)\/\.npm\/_logs\/\S*/g, "<npm-log-path>"],
	// Windows 形状的 runner 路径（同一份规则表在 Windows 也能兜住，避免换 runner 就漏）：
	// npm 在 Windows 把调试日志放在 %LOCALAPPDATA%\npm-cache\_logs\，不一定是 .npm\_logs。
	[/[A-Za-z]:\\[^\s]*\\_logs\\[^\s]*/g, "<npm-log-path>"],
	[/[A-Za-z]:\\Users\\[^\\\s]+/g, "<windows-user-path>"],
	[/\/home\/runner\S*/g, `${PLACEHOLDER}/runner`],
	[/\$\{?RUNNER_TEMP\}?\/\S+/g, `${PLACEHOLDER}/runner-temp`],
	[/%TEMP%[\\/]\S+/gi, `${PLACEHOLDER}/runner-temp`],
	[/\/(?:tmp|var\/tmp)\/\S+/g, `${PLACEHOLDER}/tmp`],
];

/**
 * 对任意文本做凭据/路径脱敏（幂等：反复应用到不动点，处理嵌套替换后的新形状）。
 * @param {unknown} text
 * @returns {string}
 */
export function sanitizeReleaseText(text) {
	let output = String(text ?? "");
	for (let pass = 0; pass < 3; pass += 1) {
		let next = output;
		for (const [pattern, replacement] of REDACTION_RULES) next = next.replace(pattern, replacement);
		if (next === output) break;
		output = next;
	}
	return output;
}

/**
 * 从 npm 输出里取错误码：只接受 `npm error code <X>` 且 X 满足白名单形状。
 * 任何注入（换行、`::error::`、超长、非白名单）都返回 `unknown`。
 * @param {unknown} text
 * @returns {string}
 */
export function npmErrorCodeFromLog(text) {
	for (const line of String(text ?? "").split(/\r?\n/)) {
		const match = /^npm (?:error|ERR!) code (\S+)\s*$/.exec(line.trim());
		if (!match) continue;
		if (NPM_CODE_RE.test(match[1])) return match[1];
	}
	return "unknown";
}

/**
 * 把一次 publish 失败归类成白名单分类（workflow 只据此分支，绝不解析日志原文）。
 * @param {unknown} text
 * @returns {{npmCode:string, category:"rejected"|"conflict"|"unknown"}}
 */
export function classifyPublishFailure(text) {
	const npmCode = npmErrorCodeFromLog(text);
	if (REJECTED_NPM_CODES.includes(npmCode)) return { npmCode, category: "rejected" };
	if (CONFLICT_NPM_CODES.includes(npmCode)) return { npmCode, category: "conflict" };
	return { npmCode, category: "unknown" };
}

/**
 * 结构化失败行：只含白名单分类、白名单码与退出码（不含任何日志内容）。
 * @param {{kind:"carrier"|"plugin"|string, category?:string, npmCode?:string, exitCode?:number|null}} input
 */
export function formatFailureLine({ kind, category = "unknown", npmCode = "unknown", exitCode = null } = {}) {
	const safeKind = kind === "carrier" || kind === "plugin" ? kind : "artifact";
	const safeCategory = ["rejected", "conflict", "unknown"].includes(category) ? category : "unknown";
	const safeCode = NPM_CODE_RE.test(String(npmCode)) ? npmCode : "unknown";
	const safeExit = Number.isInteger(exitCode) ? exitCode : null;
	const suffix = safeExit === null ? "" : ` exit=${safeExit}`;
	if (safeCategory === "rejected") {
		return `::error::${safeKind} publish rejected (npm code=${safeCode}${suffix}); no publish request was accepted.`;
	}
	if (safeCategory === "conflict") {
		return `::warning::npm reports a staged/conflicting ${safeKind} version (npm code=${safeCode}${suffix}); polling visibility without republishing.`;
	}
	return `::error::release-visibility-unknown: ${safeKind} publish result unknown (npm code=${safeCode}${suffix}); recorded as unknown, manual recovery required (do not republish/delete tag).`;
}

function readLog(file) {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

function main(argv) {
	const [command, ...rest] = argv;
	const options = { log: null, format: "json" };
	for (let index = 0; index < rest.length; index += 1) {
		if (rest[index] === "--log") options.log = path.resolve(rest[++index]);
		else if (rest[index] === "--format") options.format = rest[++index];
	}
	if (!command || command === "--help" || !options.log) {
		process.stderr.write("用法: node tools/release/lib/release-log.mjs <npm-code|classify|sanitize> --log FILE [--format env|json]\n");
		return 2;
	}
	const text = readLog(options.log);
	if (command === "npm-code") {
		process.stdout.write(`${npmErrorCodeFromLog(text)}\n`);
		return 0;
	}
	if (command === "classify") {
		const result = classifyPublishFailure(text);
		if (options.format === "env") {
			process.stdout.write(`NPM_CODE=${result.npmCode}\nCATEGORY=${result.category}\n`);
		} else {
			process.stdout.write(`${JSON.stringify(result)}\n`);
		}
		return 0;
	}
	if (command === "sanitize") {
		process.stdout.write(`${sanitizeReleaseText(text)}\n`);
		return 0;
	}
	process.stderr.write(`未知子命令: ${command}\n`);
	return 2;
}

// 用 fileURLToPath 而不是 URL.pathname：后者在 Windows（/C:/...）与含空格/百分号编码的路径上
// 会解析错，导致 CLI 静默不执行（workflow 里就成了「取不到分类」）。
const invoked = process.argv[1] ? path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) : false;
if (invoked) process.exitCode = main(process.argv.slice(2));
