// 旧自更新模块已移除；只保留两端配对/对齐仍在使用的 parseVersion 契约。
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseVersion } from "../lib/artifacts/plugin-update.js";

test("parseVersion 接受 X.Y.Z、可选 SemVer prerelease 与 X.Y.Z+N", () => {
	assert.deepEqual(parseVersion("3.2.0"), { major: 3, minor: 2, patch: 0, version: "3.2.0", prerelease: [], build: null });
	assert.deepEqual(parseVersion("3.2.0+44"), { major: 3, minor: 2, patch: 0, version: "3.2.0", prerelease: [], build: 44 });
	assert.deepEqual(parseVersion(" 3.2.0 "), { major: 3, minor: 2, patch: 0, version: "3.2.0", prerelease: [], build: null });
	assert.deepEqual(parseVersion("3.2.1-alpha.1"), { major: 3, minor: 2, patch: 1, version: "3.2.1", prerelease: ["alpha", "1"], build: null });
	assert.deepEqual(parseVersion("3.2.1-alpha.10+24"), { major: 3, minor: 2, patch: 1, version: "3.2.1", prerelease: ["alpha", "10"], build: 24 });
	for (const bad of ["3.2.1-", "3.2.1-alpha..1", "3.2.1-01", "3.2.1-alpha_1", "3.2.1-+.1", "3.2.1+", "3.2", "v3.2.0", ""]) {
		assert.equal(parseVersion(bad), null, bad);
	}
	assert.equal(parseVersion(undefined), null);
});
