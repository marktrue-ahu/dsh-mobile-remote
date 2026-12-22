// #220 S1-5：发布日志脱敏的行为级测试。
//
// 用**真实 npm 错误输出形状**（含 URL userinfo、.npmrc 凭据、Authorization 头、
// runner 临时路径与 ~/.npm/_logs 路径）验证：脱敏后不含任何凭据/路径，错误码只取
// 白名单形状，结构失败行只含白名单分类与码。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	NPM_CODE_RE,
	classifyPublishFailure,
	formatFailureLine,
	npmErrorCodeFromLog,
	sanitizeReleaseText,
} from "../tools/release/lib/release-log.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(ROOT, "tools", "release", "lib", "release-log.mjs");

/** 真实 npm 11 失败输出的典型片段（每条都含一类必须被抹掉的敏感物）。 */
const NPM_FAILURE_FIXTURES = {
	"url-userinfo": [
		"npm error code E401",
		"npm error 401 Unauthorized - PUT https://release-bot:s3cr3t-userinfo@registry.npmjs.org/@marktrue%2fdsh-mobile-remote",
		"npm error 401 Unauthorized - GET https://registry.npmjs.org/@marktrue/dsh-mobile-remote",
	].join("\n"),
	"npmrc-auth-token": [
		"npm error code ENEEDAUTH",
		"npm error //registry.npmjs.org/:_authToken=npm_abcdefghijklmnopqrstuvwxyz0123456789",
		"npm error _auth=YmFzZTY0LXNlY3JldA==",
		"npm error _password=hunter2-plaintext",
		"npm error _authToken: nmrc-colon-form-token",
	].join("\n"),
	"authorization-headers": [
		"npm error code E403",
		"npm error 403 Forbidden - authorization: Basic dXNlcjpwYXNzd29yZA==",
		"npm error 403 Forbidden - authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
		"npm error x-access-token:ghs_0123456789abcdefghijklmnopqrstuvwxyz",
	].join("\n"),
	"windows-runner-paths": [
		"npm error code E422",
		"npm error A complete log of this run can be found in: C:\\Users\\runneradmin\\AppData\\Local\\npm-cache\\_logs\\2026-12-12T06_00_00_000Z-debug-0.log",
		"npm error temp %TEMP%\\dsh-npm-9999\\carrier.tgz",
	].join("\n"),
	"github-token-and-paths": [
		"npm error code E413",
		"npm error A complete log of this run can be found in: /home/runner/.npm/_logs/2026-12-12T06_00_00_000Z-debug-0.log",
		"npm error push failed for https://x-access-token:ghp_0123456789abcdefghijklmnop@github.com/o/r.git",
		"npm error workspace /home/runner/work/dsh-mobile-remote/dsh-mobile-remote/dist/carrier.tgz",
		"npm error temp file /tmp/dsh-npm-1234/carrier.tgz",
	].join("\n"),
	"e409-staged": [
		"npm error code E409",
		"npm error 409 Conflict - staged version pending approval",
	].join("\n"),
};

/** 每个 fixture 里绝不允许出现在输出中的秘密/路径片段。 */
const FORBIDDEN = [
	"s3cr3t-userinfo",
	"npm_abcdefghijklmnopqrstuvwxyz0123456789",
	"YmFzZTY0LXNlY3JldA",
	"hunter2-plaintext",
	"nmrc-colon-form-token",
	"dXNlcjpwYXNzd29yZA",
	"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
	"ghs_0123456789abcdefghijklmnopqrstuvwxyz",
	"ghp_0123456789abcdefghijklmnop",
	"/home/runner",
	"/tmp/dsh-npm-1234",
	".npm/_logs",
	"C:\\Users\\runneradmin",
	"_logs",
	"%TEMP%",
];

test("#220 S1-5: sanitizeReleaseText 抹掉真实 npm 输出里的凭据与 runner 路径", () => {
	for (const [name, fixture] of Object.entries(NPM_FAILURE_FIXTURES)) {
		const sanitized = sanitizeReleaseText(fixture);
		for (const secret of FORBIDDEN) {
			assert.equal(sanitized.includes(secret), false, `${name} 仍泄露 ${secret}:\n${sanitized}`);
		}
		// 脱敏必须幂等（重复上报/二次处理不会复活秘密）。
		assert.equal(sanitizeReleaseText(sanitized), sanitized, `${name} 脱敏不幂等`);
		// 诊断价值保留：错误码与错误类别仍在。
		assert.match(sanitized, /^npm error code [A-Z][A-Z0-9]+$/m, `${name} 必须保留白名单错误码`);
	}
	// 正常文本不被破坏。
	assert.equal(sanitizeReleaseText("npm error 404 not found for @marktrue/dsh-mobile-remote"), "npm error 404 not found for @marktrue/dsh-mobile-remote");
});

test("#220 S1-5: npmErrorCodeFromLog 只接受白名单形状，注入一律 unknown", () => {
	assert.equal(npmErrorCodeFromLog(NPM_FAILURE_FIXTURES["url-userinfo"]), "E401");
	assert.equal(npmErrorCodeFromLog(NPM_FAILURE_FIXTURES["npmrc-auth-token"]), "ENEEDAUTH");
	assert.equal(npmErrorCodeFromLog(NPM_FAILURE_FIXTURES["authorization-headers"]), "E403");
	assert.equal(npmErrorCodeFromLog(NPM_FAILURE_FIXTURES["e409-staged"]), "E409");
	assert.equal(npmErrorCodeFromLog(NPM_FAILURE_FIXTURES["windows-runner-paths"]), "E422");
	// 注入与畸形码不得进入 CI 输出：同一行内的注入一律 unknown。
	for (const evil of [
		"npm error code E401::warning::x",
		"npm error code ../delete",
		"npm error code E4019999999",
		"npm error code $(rm -rf /)",
		"npm error code",
		"",
	]) {
		assert.equal(npmErrorCodeFromLog(evil), "unknown", JSON.stringify(evil));
	}
	// 跨行注入：只取合法那行的白名单码，注入行绝不进入输出（行内不残留）。
	const multilineInject = "npm error code E401\n::error::injected";
	assert.equal(npmErrorCodeFromLog(multilineInject), "E401");
	assert.equal(formatFailureLine({ kind: "carrier", category: "rejected", npmCode: npmErrorCodeFromLog(multilineInject) }).includes("injected"), false);
	assert.equal(npmErrorCodeFromLog("some unrelated failure"), "unknown");
	assert.equal(NPM_CODE_RE.test("E409"), true);
	assert.equal(NPM_CODE_RE.test("E409;rm"), false);
});

test("#220 S1-5: classifyPublishFailure/formatFailureLine 只输出白名单分类与码", () => {
	assert.deepEqual(classifyPublishFailure(NPM_FAILURE_FIXTURES["url-userinfo"]), { npmCode: "E401", category: "rejected" });
	assert.deepEqual(classifyPublishFailure(NPM_FAILURE_FIXTURES["e409-staged"]), { npmCode: "E409", category: "conflict" });
	assert.deepEqual(classifyPublishFailure("connection reset by peer"), { npmCode: "unknown", category: "unknown" });
	// 注入非法码 → unknown 分类，不把原值带进输出。
	assert.deepEqual(classifyPublishFailure("npm error code E401::warning::x"), { npmCode: "unknown", category: "unknown" });

	const unknownLine = formatFailureLine({ kind: "carrier", category: "unknown", npmCode: "unknown", exitCode: 1 });
	assert.equal(unknownLine, "::error::release-visibility-unknown: carrier publish result unknown (npm code=unknown exit=1); recorded as unknown, manual recovery required (do not republish/delete tag).");
	assert.equal(formatFailureLine({ kind: "plugin", category: "rejected", npmCode: "E403" }),
		"::error::plugin publish rejected (npm code=E403); no publish request was accepted.");
	assert.equal(formatFailureLine({ kind: "carrier", category: "conflict", npmCode: "E409" }),
		"::warning::npm reports a staged/conflicting carrier version (npm code=E409); polling visibility without republishing.");
	// 非法输入被降级，不会把任意字符串拼进 workflow 命令。
	assert.equal(formatFailureLine({ kind: "../x", category: "rejected", npmCode: "E401\n::error::x" }),
		"::error::artifact publish rejected (npm code=unknown); no publish request was accepted.");
});

test("#220 S1-5: CLI 只打印白名单值（workflow 用 --format env）", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-release-log-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const logFile = path.join(dir, "npm-publish.log");
	fs.writeFileSync(logFile, `${NPM_FAILURE_FIXTURES["npmrc-auth-token"]}\n`, "utf8");

	const env = spawnSync(process.execPath, [CLI, "classify", "--log", logFile, "--format", "env"], { encoding: "utf8" });
	assert.equal(env.status, 0, env.stderr);
	assert.equal(env.stdout, "NPM_CODE=ENEEDAUTH\nCATEGORY=rejected\n");
	for (const secret of FORBIDDEN) assert.equal(env.stdout.includes(secret), false);

	const code = spawnSync(process.execPath, [CLI, "npm-code", "--log", logFile], { encoding: "utf8" });
	assert.equal(code.stdout.trim(), "ENEEDAUTH");

	// sanitize 子命令仅供本机调试，也不得把凭据打印出来。
	const sanitized = spawnSync(process.execPath, [CLI, "sanitize", "--log", logFile], { encoding: "utf8" });
	assert.equal(sanitized.status, 0);
	for (const secret of FORBIDDEN) assert.equal(sanitized.stdout.includes(secret), false);

	assert.equal(spawnSync(process.execPath, [CLI, "classify"], { encoding: "utf8" }).status, 2, "缺 --log 必须拒绝");
	assert.equal(spawnSync(process.execPath, [CLI, "bogus", "--log", logFile], { encoding: "utf8" }).status, 2);
});
