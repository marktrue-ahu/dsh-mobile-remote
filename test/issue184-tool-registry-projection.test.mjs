// issue #184（评论 4240 / ADR 0006）：tool-registry developer/message 的字段级受限增删投影。
// 隐私边界：只下发 toolChanges.{added,removed} 两个工具名数组；原始 developer 消息、
// request/header、headerSeq（请求头序号，非 callId）、callId、system prompt 一律不下发，
// 详情端点也不开放 developer/message。未知/异常开发者消息保持 opaque 可见事件。
import assert from "node:assert/strict";
import {
  summarizeEvent,
  isToolRegistryChangeEvent,
  toolRegistryChangeProjection,
  isTimelineRecord,
  isLiveTimelineRecord,
  isDetailVisibleType,
} from "../lib/index.js";

const registryEvent = (overrides = {}) => ({
  seq: 42,
  type: "developer/message",
  time: 1730000000123,
  data: {
    turn: 3,
    step: 2,
    headerSeq: 7, // 这是 request/header 的事件序号，不是 callId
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

// 1. 真实 DSH 形状：source.kind=tool-registry + 纯 tool-addition/tool-removal 块。
{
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
}

// 2. 隐私：摘要不能出现任何原始 developer / header 字段。
{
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
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `摘要泄露了 ${forbidden}: ${serialized}`,
    );
  }
  // 详情端点 fail-closed：developer/message 不在 allow-list，摘要也不声明指针。
  assert.equal(isDetailVisibleType("developer/message"), false);
  assert.equal(summarizeEvent(registryEvent()).detail, undefined);
}

// 3. 只识别严格模式：source.kind 不是 tool-registry、混入其它块、缺 toolName、
//    空 toolName、空 content、非数组 content、超限块数都保持 opaque（无 data）。
{
  const variants = [
    (e) => ({ ...e, data: { ...e.data, message: { ...e.data.message, source: { kind: "plugin" } } } }),
    (e) => ({ ...e, data: { ...e.data, message: { ...e.data.message, source: {} } } }),
    (e) => ({
      ...e,
      data: {
        ...e.data,
        message: {
          ...e.data.message,
          content: [{ type: "tool-addition", toolName: "x" }, { type: "text", text: "SECRET" }],
        },
      },
    }),
    (e) => ({
      ...e,
      data: { ...e.data, message: { ...e.data.message, content: [{ type: "tool-addition" }] } },
    }),
    (e) => ({
      ...e,
      data: { ...e.data, message: { ...e.data.message, content: [{ type: "tool-removal", toolName: "" }] } },
    }),
    (e) => ({ ...e, data: { ...e.data, message: { ...e.data.message, content: [] } } }),
    (e) => ({ ...e, data: { ...e.data, message: { ...e.data.message, content: "not-array" } } }),
    (e) => ({
      ...e,
      data: {
        ...e.data,
        message: {
          ...e.data.message,
          content: Array.from({ length: 65 }, (_, i) => ({ type: "tool-addition", toolName: `t${i}` })),
        },
      },
    }),
    // 超长工具名（>300）整条降级，不把超长内容带进折叠行。
    (e) => ({
      ...e,
      data: {
        ...e.data,
        message: {
          ...e.data.message,
          content: [{ type: "tool-addition", toolName: "x".repeat(301) }],
        },
      },
    }),
    (e) => ({ ...e, type: "future/message" }),
    (e) => ({ ...e, data: undefined }),
  ];
  for (const mutate of variants) {
    const event = mutate(registryEvent());
    assert.equal(isToolRegistryChangeEvent(event), false, JSON.stringify(event).slice(0, 200));
    const summary = summarizeEvent(event);
    assert.equal(summary.data, undefined, `opaque 事件不应下发 data: ${JSON.stringify(summary)}`);
    assert.equal(summary.detail, undefined);
  }
  // 非 developer/message 类型即使带同样载荷也不是工具变更投影。
  assert.equal(isToolRegistryChangeEvent({ ...registryEvent(), type: "user/message" }), false);
}

// 4. 事件保真：tool-registry developer/message 仍是实时/历史可见事件，保持 seq 与 time。
{
  const event = registryEvent();
  assert.equal(isTimelineRecord(event), true);
  assert.equal(isLiveTimelineRecord(event), true);
  assert.equal(summarizeEvent(event).seq, event.seq);
  assert.equal(summarizeEvent(event).time, event.time);
}

// 5. 旧宿主降级：没有 toolChanges 投影字段时，App 只会看到 opaque summary，不会猜内容。
{
  const legacy = { seq: 9, type: "developer/message", data: { message: { source: { kind: "tool-registry" } } } };
  const summary = summarizeEvent(legacy);
  assert.equal(summary.data, undefined);
  assert.equal(summary.type, "developer/message");
}

console.log("PASS issue #184 tool-registry 受限投影（隐私/严格模式/事件保真/旧宿主降级）");
