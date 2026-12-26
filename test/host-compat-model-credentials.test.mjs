// #267 C2b 兼容回归：旧宿主 @deepseek-ai/dsh-credentials 没有 normalizeApiKey 导出时，插件入口不得因静态 import 在模块加载期失败。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test("旧宿主兼容：缺少 normalizeApiKey 的 dsh-credentials 下插件入口仍可加载；密钥校验为本地等价实现", () => {
	const loader = pathToFileURL(join(ROOT, "test/fixtures/old-host-credentials-loader.mjs")).href;
	const indexUrl = pathToFileURL(join(ROOT, "lib/index.js")).href;
	const dedicatedUrl = pathToFileURL(join(ROOT, "lib/settings/host-settings-dedicated.js")).href;
	const script = `
		const plugin = await import(${JSON.stringify(indexUrl)});
		const dedicated = await import(${JSON.stringify(dedicatedUrl)});
		const cases = [
			["  KEY-OK  ", true, "KEY-OK"],
			["KEY WITH SPACE", false, ""],
			["KEY\\tTAB", false, ""],
			["KEY\\u0001CTL", false, ""],
			["KEY-密钥", false, ""],
			["", false, ""],
			["K".repeat(4097), false, ""],
		];
		const results = cases.map(([value, ok, expected]) => {
			const checked = dedicated.normalizeModelApiKey(value);
			return checked.ok === ok && (!ok || checked.value === expected);
		});
		if (typeof plugin.apply !== "function") throw new Error("missing apply");
		if (!results.every(Boolean)) throw new Error("normalize mismatch: " + JSON.stringify(results));
		console.log("OLD_HOST_OK");
	`;
	const child = spawnSync(process.execPath, ["--no-warnings", "--experimental-loader", loader, "--input-type=module", "-e", script], {
		cwd: ROOT,
		encoding: "utf8",
	});
	assert.equal(child.status, 0, `旧宿主加载失败：\n${child.stderr}`);
	assert.match(child.stdout, /OLD_HOST_OK/);
});
