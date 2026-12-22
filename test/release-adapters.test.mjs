// 默认 git/npm 适配器的**有界执行**测试（issue #43 复审 m3）。
//
// 用 PATH 上的假 `npm`/`git` 脚本模拟挂起命令，验证超时被转换为稳定的
// `npm-metadata-unavailable` / `git-metadata-unavailable` reason，而不是无限等待。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	createDefaultGitAdapter,
	createDefaultNpmAdapter,
	isRfc3339Utc,
	normalizeVersionTimes,
	releaseTimeouts,
} from "../tools/release/lib/release-adapters.mjs";

function makeFakeBin(t, { npmBody = null, gitBody = null } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-adapters-bin-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const write = (name, body) => {
		const file = path.join(dir, name);
		fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, "utf8");
		fs.chmodSync(file, 0o755);
	};
	if (npmBody !== null) write("npm", npmBody);
	if (gitBody !== null) write("git", gitBody);
	return dir;
}

function envWithBin(binDir, extra = {}) {
	return {
		...process.env,
		PATH: `${binDir}:${process.env.PATH ?? ""}`,
		...extra,
	};
}

test("m3: hanging npm view is bounded and mapped to npm-metadata-unavailable", (t) => {
	const bin = makeFakeBin(t, { npmBody: "sleep 5\nexit 0" });
	const env = envWithBin(bin, { DSH_RELEASE_NPM_VIEW_TIMEOUT_MS: "120" });
	const adapter = createDefaultNpmAdapter({ packageName: "@marktrue/dsh-mobile-remote", env });
	const started = Date.now();
	assert.throws(
		() => adapter.listVersions(),
		(error) => {
			assert.equal(error.releaseReason, "npm-metadata-unavailable");
			assert.match(String(error.message), /timed out/);
			return true;
		},
	);
	assert.ok(Date.now() - started < 4000, "超时必须有界（不得真的等 5s+）");
});

test("m3: hanging git command is bounded and mapped to git-metadata-unavailable", (t) => {
	const bin = makeFakeBin(t, { gitBody: "sleep 5\nexit 0" });
	const env = envWithBin(bin, { DSH_RELEASE_GIT_TIMEOUT_MS: "120" });
	const adapter = createDefaultGitAdapter({ repoRoot: os.tmpdir(), env });
	const started = Date.now();
	assert.throws(
		() => adapter.revParse("HEAD"),
		(error) => {
			assert.equal(error.releaseReason, "git-metadata-unavailable");
			assert.match(String(error.message), /timed out/);
			return true;
		},
	);
	assert.ok(Date.now() - started < 4000, "超时必须有界");
});

test("m3: adapters honour injected env and timeout overrides (normal path)", (t) => {
	const bin = makeFakeBin(t, { npmBody: 'printf \'["3.2.4-alpha.1"]\'' });
	const env = envWithBin(bin, { DSH_RELEASE_NPM_VIEW_TIMEOUT_MS: "5000" });
	const adapter = createDefaultNpmAdapter({ packageName: "@marktrue/dsh-mobile-remote", env });
	assert.deepEqual(adapter.listVersions(), ["3.2.4-alpha.1"]);
	assert.equal(releaseTimeouts(env).npmView, 5000);
});


test("default git adapter: createBranchWithFile uses bounded git plumbing (no working-tree switch)", (t) => {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-adapters-git-"));
	t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
	const git = (...args) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
	assert.equal(git("init", "-q").status, 0);
	assert.equal(git("config", "user.email", "test@example.com").status, 0);
	assert.equal(git("config", "user.name", "test").status, 0);
	fs.writeFileSync(path.join(repo, "README.md"), "base\n");
	assert.equal(git("add", "README.md").status, 0);
	assert.equal(git("commit", "-q", "-m", "base").status, 0);

	const adapter = createDefaultGitAdapter({ repoRoot: repo, env: { ...process.env } });
	const content = `${JSON.stringify({ schema: 1, watermark: 32 })}\n`;
	const created = adapter.createBranchWithFile({
		branch: "release-meta",
		base: "HEAD",
		path: "build-policy.json",
		content,
		message: "seed",
	});
	assert.equal(created.branch, "release-meta");
	const shown = git("show", "release-meta:build-policy.json");
	assert.equal(shown.status, 0, shown.stderr);
	assert.equal(shown.stdout, content);
	// 不切换工作树：当前分支仍是初始分支（master/main），工作区无 build-policy.json。
	assert.equal(fs.existsSync(path.join(repo, "build-policy.json")), false);
});


test("task-19: default npm adapter builds correct `npm view` argv (fake npm on PATH, no network)", (t) => {
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-adapters-npm-argv-"));
	t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
	const log = path.join(bin, "calls.log");
	const script = [
		"#!/bin/sh",
		`{ for a in "$@"; do printf '%s\\t' "$a"; done; printf '\\n'; } >> "${log}"`,
		'case " $* " in',
		`  *" missing-pkg"*) printf 'npm error code E404\\n' >&2; exit 1 ;;`,
		`  *" versions "*) printf '["3.2.4-alpha.1"]' ;;`,
		`  *" dist-tags "*) printf '{"latest":"3.2.4-alpha.1","alpha":"3.2.4-alpha.1"}' ;;`,
		`  *"@9.9.9 "*) printf 'npm error code E404\\n' >&2; exit 1 ;;`,
		`  *) printf '{"version":"3.2.4-alpha.1"}' ;;`,
		"esac",
		"",
	].join("\n");
	const npmFile = path.join(bin, "npm");
	fs.writeFileSync(npmFile, script, "utf8");
	fs.chmodSync(npmFile, 0o755);

	const env = envWithBin(bin, { DSH_RELEASE_NPM_VIEW_TIMEOUT_MS: "5000" });
	const packageName = "@marktrue/dsh-mobile-remote";
	const adapter = createDefaultNpmAdapter({ packageName, env });

	assert.deepEqual(adapter.listVersions(), ["3.2.4-alpha.1"]);
	assert.deepEqual(adapter.viewVersion(packageName, "3.2.4-alpha.1"), { version: "3.2.4-alpha.1" });
	assert.equal(adapter.viewVersion(packageName, "9.9.9"), null);
	assert.deepEqual(adapter.distTags(), { latest: "3.2.4-alpha.1", alpha: "3.2.4-alpha.1" });

	const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => line.split("\t").filter(Boolean));
	assert.deepEqual(calls[0], ["view", packageName, "versions", "--json", "--prefer-online"]);
	assert.deepEqual(calls[1], ["view", `${packageName}@3.2.4-alpha.1`, "--json", "--prefer-online"]);
	assert.deepEqual(calls[2], ["view", `${packageName}@9.9.9`, "--json", "--prefer-online"]);
	assert.deepEqual(calls[3], ["view", packageName, "dist-tags", "--json", "--prefer-online"]);

	// registry 参数按包名（不是带 @version 的 spec）推导 scoped registry。
	const registry = "https://registry.example/";
	const registryAdapter = createDefaultNpmAdapter({ packageName, registry, env });
	assert.deepEqual(registryAdapter.listVersions(), ["3.2.4-alpha.1"]);
	const registryCall = fs.readFileSync(log, "utf8").trim().split("\n").at(-1).split("\t").filter(Boolean);
	assert.deepEqual(registryCall, [
		"view", packageName, "versions", "--json", "--prefer-online",
		"--registry", registry, `--@marktrue:registry=${registry}`,
	]);

	// E404 仍映射为 missing（不抛错）。
	const missingAdapter = createDefaultNpmAdapter({ packageName: "missing-pkg", env });
	assert.deepEqual(missingAdapter.listVersions(), []);
	assert.equal(missingAdapter.viewVersion("missing-pkg", "1.0.0"), null);
});

// ── #220 S1：严格 `time` 视图（区分「非法」与「缺席」）─────────────────────────────

test("#220 S1: normalizeVersionTimes 区分合法空视图 / 缺席 / 非法形状", () => {
	// 合法空对象：唯一表示「本视图无条目」。
	const empty = normalizeVersionTimes({});
	assert.equal(empty.k, "valid");
	assert.equal(empty.value.size, 0);
	// 缺失 / null → missing（不是「没有条目」）。
	assert.deepEqual(normalizeVersionTimes(null), { k: "unavailable", reason: "missing" });
	assert.deepEqual(normalizeVersionTimes(undefined), { k: "unavailable", reason: "missing" });
	// 数组 / 标量 / 非对象 → malformed。
	for (const value of [[], "2026-12-01T00:00:00Z", 42, true]) {
		assert.deepEqual(normalizeVersionTimes(value), { k: "unavailable", reason: "malformed" }, JSON.stringify(value));
	}
	// 合法条目：插件版本与 carrier 版本（X.Y.Z-app）都是合法时间键。
	const valid = normalizeVersionTimes({
		created: "2026-11-02T00:00:00.000Z",
		modified: "2026-12-01T12:00:00.000Z",
		"3.2.4-alpha.1": "2026-12-01T12:00:00.000Z",
		"3.2.4-alpha.1-app": "2026-12-01T12:00:00.500Z",
	});
	assert.equal(valid.k, "valid");
	assert.equal(valid.value.get("3.2.4-alpha.1"), "2026-12-01T12:00:00.000Z");
	assert.equal(valid.value.get("3.2.4-alpha.1-app"), "2026-12-01T12:00:00.500Z");
	// 坏日期 / 非版本键 / 非对象条目 → malformed（绝不伪装成 {}）。
	assert.deepEqual(normalizeVersionTimes({ "3.2.4-alpha.1": "not-a-date" }), { k: "unavailable", reason: "malformed" });
	assert.deepEqual(normalizeVersionTimes({ "3.2.4-alpha.1": "2026-02-31T00:00:00Z" }), { k: "unavailable", reason: "malformed" });
	assert.deepEqual(normalizeVersionTimes({ "3.2.4-alpha.1": "2026-12-01T00:00:00+08:00" }), { k: "unavailable", reason: "malformed" });
	assert.deepEqual(normalizeVersionTimes({ "not-a-version": "2026-12-01T00:00:00Z" }), { k: "unavailable", reason: "malformed" });
	assert.deepEqual(normalizeVersionTimes({ "3.2.4-alpha.1": null }), { k: "unavailable", reason: "malformed" });
	assert.deepEqual(normalizeVersionTimes({ created: "yesterday" }), { k: "unavailable", reason: "malformed" });
	// npm 的 unpublish 特殊对象：保留但绝不当负证明（不作为条目进入 Map）。
	const unpublished = normalizeVersionTimes({ unpublished: { time: "2026-12-01T00:00:00Z", versions: ["3.2.4-alpha.1"] } });
	assert.equal(unpublished.k, "valid");
	assert.equal(unpublished.value.size, 0);
});

test("#220 S1: isRfc3339Utc 只接受真实存在的 UTC 时间戳", () => {
	assert.equal(isRfc3339Utc("2026-12-01T00:00:00Z"), true);
	assert.equal(isRfc3339Utc("2026-12-01T00:00:00.123Z"), true);
	assert.equal(isRfc3339Utc("2026-12-01T00:00:00+00:00"), false, "带偏移必须先归一化成 Z");
	assert.equal(isRfc3339Utc("2026-13-01T00:00:00Z"), false);
	assert.equal(isRfc3339Utc("2026-02-30T00:00:00Z"), false);
	assert.equal(isRfc3339Utc("2026-12-01 00:00:00Z"), false);
	assert.equal(isRfc3339Utc(""), false);
	assert.equal(isRfc3339Utc(null), false);
});

test("#220 S1: 默认 npm 适配器 versionTimes 读不到时返回 unavailable（不伪造空视图）", (t) => {
	const missing = makeFakeBin(t, { npmBody: 'echo "npm error code E404" >&2\nexit 1' });
	const missingAdapter = createDefaultNpmAdapter({
		packageName: "@marktrue/dsh-mobile-remote",
		env: envWithBin(missing, { DSH_RELEASE_NPM_VIEW_TIMEOUT_MS: "5000" }),
	});
	assert.deepEqual(missingAdapter.versionTimes(), { k: "unavailable", reason: "missing" });

	const malformed = makeFakeBin(t, { npmBody: "echo '\"2026-12-01T00:00:00Z\"'\nexit 0" });
	const malformedAdapter = createDefaultNpmAdapter({
		packageName: "@marktrue/dsh-mobile-remote",
		env: envWithBin(malformed, { DSH_RELEASE_NPM_VIEW_TIMEOUT_MS: "5000" }),
	});
	assert.deepEqual(malformedAdapter.versionTimes(), { k: "unavailable", reason: "malformed" });

	const valid = makeFakeBin(t, {
		npmBody: "echo '{\"3.2.4-alpha.1\":\"2026-12-01T00:00:00.000Z\",\"created\":\"2026-11-01T00:00:00.000Z\"}'\nexit 0",
	});
	const validAdapter = createDefaultNpmAdapter({
		packageName: "@marktrue/dsh-mobile-remote",
		env: envWithBin(valid, { DSH_RELEASE_NPM_VIEW_TIMEOUT_MS: "5000" }),
	});
	const view = validAdapter.versionTimes();
	assert.equal(view.k, "valid");
	assert.equal(view.value.get("3.2.4-alpha.1"), "2026-12-01T00:00:00.000Z");
});
