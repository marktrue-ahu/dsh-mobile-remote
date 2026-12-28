// npm 正式渠道的依赖键自描述（包名带 scope 后，profile 里的依赖键随之改变）。
// 自更新已移除；dependencyKeysFor/findProfileDir 仅保留给 profile 定位与旧锁只读核对。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	LEGACY_DEPENDENCY_KEY,
	dependencyKeyIn,
	dependencyKeysFor,
	findProfileDir,
} from "../lib/update/plugin-update-transaction.js";

const SCOPED = "@marktrue/dsh-mobile-remote";

async function makePlugin(root, name) {
	await mkdir(join(root, "lib"), { recursive: true });
	await writeFile(join(root, "package.json"), JSON.stringify({ name, version: "3.2.0", dependencies: { qrcode: "^1.5.4" } }));
	await writeFile(join(root, "lib", "index.js"), "export const x = 1;\n");
}

test("dependencyKeysFor：从插件自己的包名推导，并保留旧键兜底", async () => {
	const base = await mkdtemp(join(tmpdir(), "depkey-"));
	try {
		const scoped = join(base, "scoped");
		await makePlugin(scoped, SCOPED);
		assert.deepEqual(dependencyKeysFor(scoped), [SCOPED, LEGACY_DEPENDENCY_KEY]);

		const legacy = join(base, "legacy");
		await makePlugin(legacy, LEGACY_DEPENDENCY_KEY);
		assert.deepEqual(dependencyKeysFor(legacy), [LEGACY_DEPENDENCY_KEY], "同键不重复");

		assert.deepEqual(dependencyKeysFor(join(base, "missing")), [LEGACY_DEPENDENCY_KEY], "读不到包名时退回旧键");
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

test("findProfileDir：scope 键的 profile 也能被验证式定位到", async () => {
	const base = await mkdtemp(join(tmpdir(), "depkey-profile-"));
	try {
		const pluginRoot = join(base, "plugin");
		await makePlugin(pluginRoot, SCOPED);
		const profile = join(base, "profile");
		const installed = join(profile, "node_modules", "dsh-mobile-remote");
		await makePlugin(installed, SCOPED);
		await writeFile(join(profile, "package.json"), JSON.stringify({
			name: "web-profile", dependencies: { [SCOPED]: "^3.2.0", qrcode: "^1.5.4" },
		}));

		const found = findProfileDir(installed, {
			readJson: (f) => JSON.parse(readFileSync(f, "utf8")),
		});
		assert.equal(found, profile);
		assert.equal(dependencyKeyIn(JSON.parse(await readFile(join(profile, "package.json"), "utf8")), [SCOPED]), SCOPED);
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});
