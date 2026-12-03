// issue #191（#188 切片 3）：上下文注入投影 C1 sourceLabel + C2 capabilities.contextInjection。
//
// 契约（docs/03-api.md §3.1/§3.6）：
//   - 字段：`user/message.data.sourceLabel` / `developer/message.data.sourceLabel`；
//   - 派生：宿主从 `message.source` **白名单**派生（agent-instructions → changes[].path；
//     skill-invocation → name；session-reference → references[].label；tool-registry 走既有 toolChanges，不发）；
//   - 长度/形状：≤120 字符、非空、无 C0/DEL 控制字符；超限/含控制字符/形状异常 → **整个字段省略**；
//   - 隐私：不下发 form 原文、references/changes 数组、source 对象、消息正文；
//   - 兼容：旧 App 忽略该字段；旧宿主缺失 → App 回退 sourceKind 粗标签（App 侧测试覆盖）。
import test from "node:test";
import assert from "node:assert/strict";
import {
	summarizeEvent,
	contextInjectionLabelOf,
	contextInjectionCapabilityOf,
	CONTEXT_INJECTION_LABEL_MAX,
	CONTEXT_INJECTION_PRODUCERS,
	isTimelineRecord,
	isLiveTimelineRecord,
} from "../lib/index.js";

const userMessage = (source, content = [{ type: "text", text: "注入正文 SECRET-BODY" }], seq = 51) => ({
	seq,
	type: "user/message",
	time: 1730000000123,
	data: { id: `um-${seq}`, content, source },
});

const developerMessage = (source, seq = 52) => ({
	seq,
	type: "developer/message",
	time: 1730000000123,
	data: {
		turn: 2,
		step: 1,
		headerSeq: 11,
		message: {
			id: `dm-${seq}`,
			role: "developer",
			source,
			content: [{ type: "text", text: "SECRET-DEVELOPER" }],
		},
	},
});

test("C1：白名单 producer 派生短显示名", () => {
	assert.equal(
		contextInjectionLabelOf({ kind: "agent-instructions", form: "instructions", changes: [{ action: "set", scope: "project", path: "AGENTS.md" }] }),
		"AGENTS.md",
	);
	assert.equal(
		contextInjectionLabelOf({ kind: "agent-instructions", form: "instructions", changes: [
			{ action: "set", scope: "project", path: "AGENTS.md" },
			{ action: "set", scope: "local", path: "AGENTS.md" },
			{ action: "set", scope: "user", path: "~/.dsh/AGENTS.md" },
		] }),
		"AGENTS.md、~/.dsh/AGENTS.md",
		"同文件多 scope 去重，多文件按出现顺序连接",
	);
	assert.equal(contextInjectionLabelOf({ kind: "skill-invocation", form: "instructions", name: "gitlab-api" }), "gitlab-api");
	assert.equal(
		contextInjectionLabelOf({ kind: "session-reference", form: "recall", version: 1, references: [
			{ sessionId: "s-1", label: "上一轮排障", capturedThroughSeq: 9 },
			{ sessionId: "s-2", label: "契约讨论", capturedThroughSeq: 12 },
		] }),
		"上一轮排障、契约讨论",
	);
});

test("C1：长度上限 120 字符，超长整字段省略（不截断）", () => {
	const atLimit = "x".repeat(CONTEXT_INJECTION_LABEL_MAX);
	assert.equal(CONTEXT_INJECTION_LABEL_MAX, 120);
	assert.equal(contextInjectionLabelOf({ kind: "skill-invocation", name: atLimit }), atLimit);
	assert.equal(contextInjectionLabelOf({ kind: "skill-invocation", name: `${atLimit}x` }), undefined);
	const over = summarizeEvent(userMessage({
		kind: "agent-instructions",
		form: "instructions",
		changes: [{ action: "set", scope: "project", path: `${atLimit}x` }],
	}));
	assert.equal(over.data?.sourceLabel, undefined, "超长必须整字段省略");
	assert.equal(over.data?.sourceKind, "agent-instructions", "省略 sourceLabel 不影响既有 sourceKind");
	assert.equal(over.data?.text, "注入正文 SECRET-BODY", "既有 text clamp 语义不变");
});

test("C1：控制字符（C0/DEL）整字段省略", () => {
	for (const name of ["evil\n伪造", "evil\r伪造", "evil\t伪造", "evil\u0000", "evil\u007f"]) {
		assert.equal(contextInjectionLabelOf({ kind: "skill-invocation", name }), undefined, JSON.stringify(name));
	}
});

test("C1：形状异常一律省略，不猜测、不兜底", () => {
	const cases = [
		undefined,
		null,
		"agent-instructions",
		42,
		[],
		{},
		{ kind: "agent-instructions", form: "instructions" },
		{ kind: "agent-instructions", form: "instructions", changes: [] },
		{ kind: "agent-instructions", form: "instructions", changes: "AGENTS.md" },
		{ kind: "agent-instructions", form: "instructions", changes: [{ action: "set", scope: "project" }] },
		{ kind: "agent-instructions", form: "instructions", changes: [{ action: "set", scope: "project", path: "" }] },
		{ kind: "agent-instructions", form: "instructions", changes: [{ path: 42 }] },
		{ kind: "agent-instructions", form: "instructions", changes: [null] },
		{ kind: "skill-invocation", form: "instructions" },
		{ kind: "skill-invocation", form: "instructions", name: 42 },
		{ kind: "skill-invocation", form: "instructions", name: "" },
		{ kind: "session-reference", form: "recall", references: "s-1" },
		{ kind: "session-reference", form: "recall", references: [{ sessionId: "s-1" }] },
		{ kind: "session-reference", form: "recall", references: [] },
	];
	for (const source of cases) {
		assert.equal(contextInjectionLabelOf(source), undefined, JSON.stringify(source));
	}
});

test("C1：白名单外来源（user/plugin/tool/tool-registry/system-prompt）不派生", () => {
	for (const source of [
		{ kind: "user" },
		{ kind: "plugin", plugin: "x", form: "notice", summary: "通知" },
		{ kind: "tool", callId: "call-1" },
		{ kind: "tool-registry" },
		{ kind: "system-prompt" },
		{ kind: "runtime-context" },
		{ kind: "model", provider: "x" },
	]) {
		assert.equal(contextInjectionLabelOf(source), undefined, JSON.stringify(source));
	}
});

test("C1 user/message：只增 sourceLabel，原有字段与 clamp 不变", () => {
	const summary = summarizeEvent(userMessage({ kind: "agent-instructions", form: "instructions", changes: [{ action: "set", scope: "project", path: "AGENTS.md" }] }));
	assert.equal(summary.seq, 51);
	assert.equal(summary.type, "user/message");
	assert.equal(summary.time, 1730000000123);
	assert.equal(summary.data.sourceLabel, "AGENTS.md");
	assert.equal(summary.data.sourceKind, "agent-instructions");
	assert.equal(summary.data.messageId, "um-51");
	assert.equal(summary.data.text, "注入正文 SECRET-BODY");
	// 隐私：只下发显示名——无 form/references/changes/source；正文只走既有 text（不复制）。
	const wire = JSON.stringify(summary);
	assert.equal(wire.split("SECRET-BODY").length - 1, 1, "正文只出现在既有 text 字段，不额外复制");
	assert.ok(!wire.includes('"form"') && !wire.includes('"changes"') && !wire.includes('"scope"'), wire);
	assert.ok(!wire.includes('"source"'), wire);
});

test("C1 developer/message：opaque 只增 sourceLabel（无 source/message/content/headerSeq）", () => {
	const summary = summarizeEvent(developerMessage({
		kind: "agent-instructions",
		form: "instructions",
		changes: [{ action: "set", scope: "project", path: ".github/AGENTS.md" }],
	}));
	assert.deepEqual(summary.data, { sourceLabel: ".github/AGENTS.md" });
	assert.equal(summary.detail, undefined, "developer/message 仍 fail-closed 无详情指针");
	assert.equal(summary.seq, 52);
	const wire = JSON.stringify(summary);
	assert.ok(!wire.includes("SECRET-DEVELOPER"), wire);
	assert.ok(!wire.includes("headerSeq") && !wire.includes("dm-52") && !wire.includes('"source"'), wire);
});

test("C1 developer/message：无标签/非白名单仍只保留 {seq,type}", () => {
	for (const source of [undefined, { kind: "tool-registry" }, { kind: "plugin", plugin: "x" }, { kind: "agent-instructions", changes: [] }]) {
		const summary = summarizeEvent(developerMessage(source));
		assert.equal(summary.data, undefined, JSON.stringify(source));
		assert.equal(summary.detail, undefined);
	}
});

test("C1 兼容：旧事件形状（无 source/无 form）行为不变", () => {
	const legacyUser = summarizeEvent({ seq: 53, type: "user/message", data: { id: "um-53", content: [{ type: "text", text: "hi" }] } });
	assert.equal(legacyUser.data.sourceLabel, undefined);
	assert.equal(legacyUser.data.text, "hi");
	assert.equal(legacyUser.data.sourceKind, undefined);
	// 旧版 assistant/工具事件完全不受影响。
	const tool = summarizeEvent({ seq: 54, type: "tool/call", data: { turn: 1, step: 1, callId: "c", name: "shell", arguments: "{}" } });
	assert.equal(tool.data.sourceLabel, undefined);
	assert.equal(tool.data.name, "shell");
});

test("C2：能力位形状与 producer 清单（旧 App 忽略、新 App 按 version 判定）", () => {
	const caps = contextInjectionCapabilityOf();
	assert.deepEqual(caps, { version: 1, producers: ["agent-instructions", "skill-invocation", "session-reference"] });
	assert.deepEqual([...CONTEXT_INJECTION_PRODUCERS], caps.producers);
	assert.equal(caps.version >= 1, true);
	// tool-registry 走 #184 的 toolChanges，不列入注入 producer。
	assert.ok(!caps.producers.includes("tool-registry"));
	const sourceOf = {
		"agent-instructions": { kind: "agent-instructions", form: "instructions", changes: [{ action: "set", scope: "project", path: "AGENTS.md" }] },
		"skill-invocation": { kind: "skill-invocation", form: "instructions", name: "gitlab-api" },
		"session-reference": { kind: "session-reference", form: "recall", references: [{ label: "上一轮排障" }] },
	};
	for (const kind of caps.producers) {
		assert.ok(sourceOf[kind], `新增 producer ${kind} 必须同步契约自检的派生用例`);
		assert.ok(contextInjectionLabelOf(sourceOf[kind]), `producers 内每个 kind 都必须真的能派生：${kind}`);
	}
});

test("C1/C2 不改变既有时间线过滤与事件保真", () => {
	assert.equal(isTimelineRecord({ seq: 60, type: "developer/message", data: {} }), true);
	assert.equal(isLiveTimelineRecord({ seq: 60, type: "developer/message", data: {} }), true);
	const summary = summarizeEvent(userMessage({ kind: "skill-invocation", name: "x" }));
	assert.equal(summary.type, "user/message");
});
