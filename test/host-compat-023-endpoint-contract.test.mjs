/**
 * issue #211：**端点名契约**（离线、确定性；不需要真宿主）。
 *
 * 背景：0.2.3-alpha.4 从 `@deepseek-ai/dsh-api-remotes` 里删除了 `session/modelCatalog`，
 * 改名为 `models/catalog`。这类破坏在运行时是**静默**的（`/m/api/catalog` 返回 200 + 空列表），
 * 而 canary 在无浏览器的隔离容器里无法调用模型目录（进程内 Peer 缺失，见
 * `tools/gates/host-canary/smoke.mjs` 的 session-gated 说明），所以真正的回归护栏必须离线可跑。
 *
 * 夹具 `test/fixtures/host-endpoints.json` 是各代宿主 `dsh-api-remotes` 端点描述符表的
 * **端点名全集**（从 npm tarball 的 `lib/client.js` 抽取；条数与 issue #211 记录一致：
 * 158 / 167 / 168）。断言口径：插件声明的**每个候选序列**在**每一代受支持宿主**里
 * 至少要有一个端点存在——否则该功能在那一代必然 `gateway/invocation-unavailable`。
 *
 * 重新生成夹具（需要网络；只读抽取，不改宿主）：
 *   npm pack @deepseek-ai/dsh-api-remotes@<version> && tar -xzf ... \
 *     && grep -oP '"[a-zA-Z][a-zA-Z0-9_]*\/[a-zA-Z][a-zA-Z0-9_]*":\{service:' lib/client.js \
 *     | sed 's/":{service:$//;s/^"//' | sort -u
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { RPC_ENDPOINT_CANDIDATES } from "../lib/index.js";

const fixture = JSON.parse(await readFile(new URL("./fixtures/host-endpoints.json", import.meta.url), "utf8"));
const docs = await readFile(new URL("../docs/09-compatibility.md", import.meta.url), "utf8");

/** 受支持宿主代际（与 docs/09-compatibility.md 的声明式范围一致）。 */
const SUPPORTED = ["0.2.2-rc.5", "0.2.3-alpha.3", "0.2.3-alpha.4", "0.3.0-rc.1", "0.4.0-alpha.1", "0.4.0-rc.1"];
/**
 * 只存在于 **0.2.2-rc.1 及更早**的 subagents 端点（`listChildren`/`interruptByParent` 代际）。
 * 它们本来就不在 rc.5+ 的端点表里：新版走 `subagents/interruptByUser`（由
 * `subagentsGeneration()` 按能力探测覆盖），因此本契约不对这两项断言"存在于受支持版本"；
 * 两代分叉由 `test/host-compat-022-rc2.test.mjs` 的真实形状夹具覆盖。
 */
const LEGACY_PRE_RC2_METHODS = new Set(["subagent.list", "subagent.interrupt"]);
/** 端点表条数（issue #211 事实表；夹具过期时这里会红）。 */
const EXPECTED_COUNTS = { "0.2.2-rc.5": 158, "0.2.3-alpha.3": 167, "0.2.3-alpha.4": 168, "0.3.0-rc.1": 170, "0.4.0-alpha.1": 175, "0.4.0-rc.1": 175 };

test("#211 端点夹具：各代宿主端点条数与记录一致，且与文档支持矩阵同步", () => {
	assert.deepEqual(Object.keys(fixture).sort(), [...SUPPORTED].sort());
	for (const version of SUPPORTED) {
		assert.equal(fixture[version].length, EXPECTED_COUNTS[version], `${version} 端点条数变化 → 夹具过期，需按文件头方法重新生成`);
		assert.equal(new Set(fixture[version]).size, fixture[version].length, `${version} 端点重复`);
		assert.equal(fixture[version].every((name) => /^[a-zA-Z][a-zA-Z0-9]*\/[a-zA-Z][a-zA-Z0-9]*$/.test(name)), true);
		// 夹具与文档互为防过期：新增/删除支持版本时两处必须同时更新
		assert.equal(docs.includes(version), true, `docs/09-compatibility.md 必须声明支持 ${version}`);
	}
});

test("#211 端点契约：每个候选序列在每一代受支持宿主里都至少有一个端点存在", () => {
	for (const [method, candidates] of Object.entries(RPC_ENDPOINT_CANDIDATES)) {
		assert.ok(Array.isArray(candidates) && candidates.length > 0, `${method} 必须有候选序列`);
		assert.equal(new Set(candidates).size, candidates.length, `${method} 候选重复`);
		if (LEGACY_PRE_RC2_METHODS.has(method)) continue;
		for (const version of SUPPORTED) {
			const present = candidates.filter((endpoint) => fixture[version].includes(endpoint));
			assert.ok(present.length >= 1, `${method} 在 ${version} 下无可用端点：候选 ${candidates.join(" | ")}`);
		}
	}
});

test("#211 模型目录端点：旧名属于 rc.5/alpha.3，新名属于 alpha.4，且旧名优先", () => {
	const candidates = RPC_ENDPOINT_CANDIDATES["session.models"];
	assert.deepEqual(candidates, ["session/modelCatalog", "models/catalog"], "旧名必须优先（当前主流宿主零额外调用）");
	assert.equal(fixture["0.2.2-rc.5"].includes("session/modelCatalog"), true);
	assert.equal(fixture["0.2.3-alpha.3"].includes("session/modelCatalog"), true);
	// alpha.4 把旧名删了——这就是 P0
	assert.equal(fixture["0.2.3-alpha.4"].includes("session/modelCatalog"), false);
	assert.equal(fixture["0.2.2-rc.5"].includes("models/catalog"), false);
	assert.equal(fixture["0.2.3-alpha.4"].includes("models/catalog"), true);
	// issue #222：0.3.0-rc.1 真实端点表（170 条）只有新名，旧名不存在——回退链必须命中新名。
	assert.equal(fixture["0.3.0-rc.1"].includes("session/modelCatalog"), false);
	assert.equal(fixture["0.3.0-rc.1"].includes("models/catalog"), true);
	// issue 正文说的「两代端点都在」不成立；夹具按真实 tarball 抽取，不以 issue 描述为准。
	assert.equal(fixture["0.3.0-rc.1"].length, 170);
	// 文档必须同时写清两代名字（否则读者会以为只有旧名）
	assert.equal(docs.includes("models/catalog"), true);
	assert.equal(docs.includes("session/modelCatalog"), true);
});

test("#211 端点契约：插件声明的候选名都必须真的存在于某一代受支持宿主（防拼写漂移）", () => {
	for (const [method, candidates] of Object.entries(RPC_ENDPOINT_CANDIDATES)) {
		if (LEGACY_PRE_RC2_METHODS.has(method)) continue;
		for (const endpoint of candidates) {
			const known = SUPPORTED.some((version) => fixture[version].includes(endpoint));
			assert.equal(known, true, `${method} 的候选 ${endpoint} 不在任何一代受支持宿主的端点表里`);
		}
	}
});
