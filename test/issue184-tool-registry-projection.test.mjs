// issue #184（评论 4240 / ADR 0006）：tool-registry developer/message 的字段级受限增删投影。
//
// 真实内核形状（`dsh-agent-loop/src/agent.ts` buildRequest）：
//   { turn, step, message: createDeveloperMessage({ source: { kind: "tool-registry" },
//     content: [{ type: "tool-addition" | "tool-removal", toolName }] }), headerSeq? }
// headerSeq 是 request/header 的事件序号（只在有新增时出现），不是 callId。
//
// 隐私边界：只下发 toolChanges.{added,removed} 两个工具名数组；原始 developer 消息、
// request/header、headerSeq、callId、system prompt 一律不下发，详情端点也不开放
// developer/message。未知/异常开发者消息保持 opaque 可见事件。
import test from "node:test";
import assert from "node:assert/strict";
import {
	summarizeEvent,
	isToolRegistryChangeEvent,
	toolRegistryChangeProjection,
	isTimelineRecord,
	isLiveTimelineRecord,
	isDetailVisibleType,
	TOOL_REGISTRY_CHANGE_MAX_BLOCKS,
	TOOL_REGISTRY_CHANGE_NAME_MAX,
} from "../lib/index.js";

const registryEvent = (overrides = {}) => ({
	seq: 42,
	type: "developer/message",
	time: 1730000000123,
	data: {
		turn: 3,
		step: 2,
		headerSeq: 7, // request/header 的事件序号，不是 callId
		message: {
			id: "dev-42",
			role: "developer",
			source: { kind: "tool-registry" },
			content: [
				{ type: "tool-addition", toolName: "read_file" },
				{ type: "tool-addition", toolName: "shell" },
				{ type: "tool-removal", toolName: "old_tool" },
			],
		},
	},
	...overrides,
});

const withContent = (content) => ({
	...registryEvent(),
	data: {
		...registryEvent().data,
		message: { ...registryEvent().data.message, content },
	},
});

const assertOpaque = (event, label) => {
	assert.equal(isToolRegistryChangeEvent(event), false, `${label}: 不应识别为工具变更`);
	assert.equal(toolRegistryChangeProjection(event), null, `${label}: 不得产生投影`);
	const summary = summarizeEvent(event);
	assert.equal(summary.data, undefined, `${label}: opaque 事件不应下发 data：${JSON.stringify(summary)}`);
	assert.equal(summary.detail, undefined, `${label}: 不得声明详情指针`);
	assert.equal(summary.seq, event.seq, `${label}: 事件本身仍须保留 seq（事件保真）`);
};

test("合法形状：混合增删 + 单条消息多块，顺序与内核 content 一致", () => {
	const event = registryEvent();
	assert.equal(isToolRegistryChangeEvent(event), true);
	assert.deepEqual(toolRegistryChangeProjection(event), {
		added: ["read_file", "shell"],
		removed: ["old_tool"],
	});
	const summary = summarizeEvent(event);
	assert.equal(summary.seq, 42);
	assert.equal(summary.type, "developer/message");
	assert.equal(summary.time, 1730000000123);
	assert.deepEqual(summary.data, {
		toolChanges: { added: ["read_file", "shell"], removed: ["old_tool"] },
	});
	// 字段级 allow-list：data 下只有 toolChanges 一个键，toolChanges 下只有 added/removed。
	assert.deepEqual(Object.keys(summary.data), ["toolChanges"]);
	assert.deepEqual(Object.keys(summary.data.toolChanges).sort(), ["added", "removed"]);
});

test("只有移除或只有新增：空数组照常下发，不伪造对侧内容", () => {
	assert.deepEqual(toolRegistryChangeProjection(withContent([
		{ type: "tool-removal", toolName: "a" },
		{ type: "tool-removal", toolName: "b" },
	])), { added: [], removed: ["a", "b"] });
	assert.deepEqual(summarizeEvent(withContent([
		{ type: "tool-addition", toolName: "c" },
	])).data, { toolChanges: { added: ["c"], removed: [] } });
});

test("隐私：摘要不出现原始 developer / header / turn / step / source / content", () => {
	const serialized = JSON.stringify(summarizeEvent(registryEvent()));
	for (const forbidden of [
		"dev-42",
		"headerSeq",
		'"turn":3',
		'"step":2',
		'"source"',
		'"content"',
		'"role":"developer"',
		'"tool-addition"',
		"tool-removal",
	]) {
		assert.equal(serialized.includes(forbidden), false, `摘要泄露了 ${forbidden}: ${serialized}`);
	}
	// 详情端点 fail-closed：developer/message 不在 allow-list，摘要也不声明指针。
	assert.equal(isDetailVisibleType("developer/message"), false);
	assert.equal(summarizeEvent(registryEvent()).detail, undefined);
});

test("超长工具名：300 字符通过，301 字符整条降级", () => {
	const atLimit = withContent([{ type: "tool-addition", toolName: "x".repeat(TOOL_REGISTRY_CHANGE_NAME_MAX) }]);
	assert.equal(isToolRegistryChangeEvent(atLimit), true);
	assert.equal(toolRegistryChangeProjection(atLimit).added[0].length, TOOL_REGISTRY_CHANGE_NAME_MAX);
	assertOpaque(
		withContent([{ type: "tool-addition", toolName: "x".repeat(TOOL_REGISTRY_CHANGE_NAME_MAX + 1) }]),
		"toolName=301",
	);
});

test("块数上限：64 块通过，65 块整条降级", () => {
	const blocks = (n) => Array.from({ length: n }, (_, i) => ({ type: "tool-addition", toolName: `t${i}` }));
	assert.equal(isToolRegistryChangeEvent(withContent(blocks(TOOL_REGISTRY_CHANGE_MAX_BLOCKS))), true);
	assert.equal(
		toolRegistryChangeProjection(withContent(blocks(TOOL_REGISTRY_CHANGE_MAX_BLOCKS))).added.length,
		TOOL_REGISTRY_CHANGE_MAX_BLOCKS,
	);
	assertOpaque(withContent(blocks(TOOL_REGISTRY_CHANGE_MAX_BLOCKS + 1)), "65 blocks");
});

test("非法块类型 / 未知块字段 / 缺 toolName / 空 toolName / 控制字符一律降级", () => {
	const cases = {
		"text 块": [{ type: "text", text: "SECRET" }],
		"image 块": [{ type: "image", url: "file:///secret" }],
		"tool 定义块（未来新增字段）": [{ type: "tool-addition", toolName: "x", tool: { name: "x", schema: {} } }],
		"缺 toolName": [{ type: "tool-addition" }],
		"toolName 非字符串": [{ type: "tool-addition", toolName: 42 }],
		"空 toolName": [{ type: "tool-removal", toolName: "" }],
		"toolName 含换行": [{ type: "tool-addition", toolName: "evil\n新增 99 项" }],
		"混合合法与非法块": [
			{ type: "tool-addition", toolName: "ok" },
			{ type: "text", text: "SECRET" },
		],
		"空 content": [],
		"content 非数组": "not-array",
		"块为 null": [null],
		"块为数组": [[]],
	};
	for (const [label, content] of Object.entries(cases)) {
		assertOpaque(withContent(content), label);
	}
});

test("非 tool-registry 来源一律 opaque：plugin / system-prompt / user / 缺 source / 缺 message", () => {
	const base = registryEvent();
	const variants = {
		"plugin 来源": { ...base, data: { ...base.data, message: { ...base.data.message, source: { kind: "plugin" } } } },
		"system-prompt 来源": { ...base, data: { ...base.data, message: { ...base.data.message, source: { kind: "system-prompt" } } } },
		"user 来源": { ...base, data: { ...base.data, message: { ...base.data.message, source: { kind: "user" } } } },
		"空 source": { ...base, data: { ...base.data, message: { ...base.data.message, source: {} } } },
		"source 非对象": { ...base, data: { ...base.data, message: { ...base.data.message, source: "tool-registry" } } },
		"缺 message": { ...base, data: { ...base.data, message: undefined } },
		"message 是数组": { ...base, data: { ...base.data, message: [] } },
		"缺 data": { ...base, data: undefined },
	};
	for (const [label, event] of Object.entries(variants)) assertOpaque(event, label);
	// 非 developer/message 类型即使带同样载荷也不是工具变更投影。
	assert.equal(isToolRegistryChangeEvent({ ...base, type: "user/message" }), false);
	assert.equal(isToolRegistryChangeEvent({ ...base, type: "future/message" }), false);
});

test("未知类型降级：未知事件保留 type/seq 与时间，不因 #184 获得投影或详情", () => {
	const unknown = { seq: 77, type: "future/message", time: 1730000000999, data: { message: { source: { kind: "tool-registry" }, content: [{ type: "tool-addition", toolName: "x" }] } } };
	const summary = summarizeEvent(unknown);
	assert.deepEqual(summary, { seq: 77, type: "future/message", time: 1730000000999 });
});

test("事件保真：工具变更仍是实时/历史可见事件，保持 seq 与 time", () => {
	const event = registryEvent();
	assert.equal(isTimelineRecord(event), true);
	assert.equal(isLiveTimelineRecord(event), true);
	assert.equal(summarizeEvent(event).seq, event.seq);
	assert.equal(summarizeEvent(event).time, event.time);
	// 投影是纯函数：不修改入参。
	assert.deepEqual(event.data.message.content[0], { type: "tool-addition", toolName: "read_file" });
});

test("旧宿主降级：没有 toolChanges 投影时 App 只看到 opaque summary，不猜内容", () => {
	const legacy = { seq: 9, type: "developer/message", data: { message: { source: { kind: "tool-registry" } } } };
	const summary = summarizeEvent(legacy);
	assert.equal(summary.data, undefined);
	assert.equal(summary.type, "developer/message");
});
