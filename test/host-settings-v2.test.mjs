// #231 / #245：宿主设置 v2 只读发现契约。
//
// 覆盖：
//   1. 能力握手（动态读可用/不可用、写能力恒 false）+ 旧宿主/无 settings 降级；
//   2. 动态发现所有可 describe 的 volatile 命名空间（含 autoGenerate:false 第三方）；
//      namespace 排序/分页/游标签名/epoch 绑定/重复描述符 fail-closed；
//   3. 字段投影：类型/约束/enum/嵌套 object/dict/array/union；来源与默认；
//   4. 脱敏：secret/credential-ref 只给 configured；hidden/业务对象/未知形状只给占位；
//      路径/URL/连接串/凭据值逐字段擦除；默认值旁路与动态敏感键匿名；
//   5. 路由：显式 x-mobile-token（Cookie-only 401）、GET/HEAD、405、no-store、
//      旧 /m/api/host-settings 兼容、第三方命名空间与专用页/自定义页提示元数据。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	HOST_SETTINGS_V2_CONTRACT_VERSION,
	HOST_SETTINGS_V2_POLICY,
	HOST_SETTINGS_V2_POLICY_VERSION,
	createHostSettingsV2Reader,
} from "../lib/settings/host-settings-v2.js";

const envelope = (refs, rootUid) => ({ uid: rootUid, refs });
const modelSchema = () => envelope({
	1: { type: "string", meta: {} },
	2: { type: "string", meta: { role: "secret" } },
	3: { type: "string", meta: { description: "模型名" } },
	4: { type: "string", meta: { role: "credential-ref" } },
	5: { type: "object", meta: {}, dict: { displayName: 1, apiKey: 2, baseURL: 3, apiKeyEnv: 4 } },
	6: { type: "dict", meta: {}, inner: 5 },
	7: { type: "object", meta: {}, dict: { providers: 6 } },
}, 7);

const row = ({
	ns = "dsh-connect-workbuddy",
	schema = modelSchema(),
	value = {},
	base = {},
	user = {},
	secrets = [],
	revision = 4,
	autoGenerate = false,
	applies = "live",
	omitLayers = false,
} = {}) => {
	const out = { ns, schema, revision, autoGenerate, applies, value, secrets };
	if (!omitLayers) { out.base = base; out.user = user; }
	return out;
};

const makeSettings = (rows, seen = []) => ({
	describe(options) {
		seen.push(options);
		return rows;
	},
});

const reader = (overrides = {}) => createHostSettingsV2Reader({
	secret: Buffer.alloc(32, 7),
	epoch: "epoch-1",
	now: () => "2026-12-23T00:00:00.000Z",
	hostVersion: () => "0.3.0-rc.4",
	pluginVersion: () => "3.5.0",
	...overrides,
});

const findField = (fields, path) => {
	const visit = (list) => {
		for (const field of list ?? []) {
			if (Array.isArray(field.path) && field.path.length === path.length && field.path.every((seg, i) => seg === path[i])) return field;
			const nested = visit(field.children);
			if (nested) return nested;
		}
		return undefined;
	};
	return visit(fields);
};

// ── 1. 能力握手与解析器契约 ────────────────────────────────────────────────

test("capabilities：动态读可用；写能力由门禁动态判定（默认不可用 scalarWrite/structuredWrite=false），secret/credential/audit=false；limits/epoch/policyVersion 完整", () => {
	const seen = [];
	const body = reader().capabilities(makeSettings([row()], seen));
	assert.equal(body.ok, true);
	assert.equal(body.contractVersion, HOST_SETTINGS_V2_CONTRACT_VERSION);
	assert.equal(body.epoch, "epoch-1");
	assert.equal(body.policyVersion, HOST_SETTINGS_V2_POLICY_VERSION);
	assert.equal(body.policyVersion, 6);
	assert.equal(HOST_SETTINGS_V2_POLICY.version, 6);
	assert.equal(HOST_SETTINGS_V2_POLICY.dynamicDictDefault, "deny");
	assert.equal(HOST_SETTINGS_V2_POLICY.unclassifiedKeyDefault, "deny");
	assert.ok(HOST_SETTINGS_V2_POLICY.sensitiveCanonicalKeys.includes("apikey"));
	assert.ok(HOST_SETTINGS_V2_POLICY.sensitiveCanonicalKeys.includes("accesstoken"));
	assert.ok(HOST_SETTINGS_V2_POLICY.sensitiveCanonicalKeys.includes("apikeyenv"));
	assert.deepEqual(HOST_SETTINGS_V2_POLICY.allowedDynamicDictPaths, []);
	assert.deepEqual(body.features, {
		dynamicRead: true,
		scalarWrite: false,
		structuredWrite: false,
		secretWrite: false,
		credentialWrite: false,
		auditRead: false,
	});
	assert.deepEqual(body.reasons, {});
	assert.deepEqual(body.limits, { maxOps: 64, maxBodyBytes: 65536, maxDepth: 12 });
	assert.deepEqual(seen[0], { redactSecrets: true }, "必须以 redactSecrets:true 调用 describe");
});

test("capabilities：无 settings / 只有 get() / describe 抛错 / 非数组 → dynamicRead=false + 稳定 reason", () => {
	const cases = [
		[undefined, "settings-service-missing"],
		[{ get: () => ({}) }, "settings-describe-unavailable"],
		[{ describe() { throw new Error("boom"); } }, "settings-describe-threw"],
		[{ describe: () => ({ rows: [] }) }, "settings-describe-shape-invalid"],
	];
	for (const [settings, reason] of cases) {
		const body = reader().capabilities(settings);
		assert.equal(body.features.dynamicRead, false);
		assert.equal(body.reasons.dynamicRead, reason);
		assert.equal(body.features.scalarWrite, false);
		const listed = reader().namespaces(settings);
		assert.equal(listed.status, 503);
		assert.equal(listed.body.ok, false);
		assert.equal(listed.body.error, "capability-unavailable");
		assert.equal(listed.body.reason, reason);
		assert.equal(JSON.stringify(listed.body).includes("boom"), false, "不得回显原始异常");
	}
});

// ── 2. 动态发现 / 分页 / 类别元数据 ────────────────────────────────────────

test("namespaces：动态发现非白名单第三方命名空间（含 autoGenerate:false），稳定按 ns 排序", () => {
	const r = reader();
	const { status, body } = r.namespaces(makeSettings([
		row({ ns: "web-search-deepseek", schema: envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict: { model: 1 } } }, 2), value: { model: "x" } }),
		row({ ns: "dsh-connect-workbuddy", autoGenerate: false, value: { providers: {} } }),
		row({ ns: "aten-notes", autoGenerate: false, schema: envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict: { title: 1 } } }, 2), value: { title: "hello" } }),
	]));
	assert.equal(status, 200);
	assert.equal(body.ok, true);
	assert.equal(body.contractVersion, 2);
	assert.deepEqual(body.items.map((item) => item.ns), ["aten-notes", "dsh-connect-workbuddy", "web-search-deepseek"]);
	const third = body.items.find((item) => item.ns === "aten-notes");
	assert.equal(third.autoGenerate, false, "autoGenerate:false 不隐藏命名空间");
	assert.equal(third.desktopUi, "unknown", "autoGenerate:false 不得被误标为已知自定义页");
	assert.equal(third.editor, "dynamic");
	assert.equal(third.revision, 4);
	assert.equal(third.applies, "reportedLive");
	assert.equal(third.fieldCount, 1);
	assert.equal(third.overrideCount, 0);
	assert.equal(JSON.stringify(body).includes("hello"), false, "列表响应不含配置值");
});

test("namespaces：游标不透明、绑定 epoch、分页不重不漏；篡改/换 epoch/非法 limit → 400", () => {
	const r = reader();
	const rows = ["a-ns", "b-ns", "c-ns"].map((ns) => row({ ns }));
	const settings = makeSettings(rows);
	const first = r.namespaces(settings, { limit: "2" });
	assert.equal(first.status, 200);
	assert.deepEqual(first.body.items.map((i) => i.ns), ["a-ns", "b-ns"]);
	assert.equal(typeof first.body.nextCursor, "string");
	assert.ok(first.body.nextCursor.includes("."));
	const second = r.namespaces(settings, { limit: "2", cursor: first.body.nextCursor });
	assert.deepEqual(second.body.items.map((i) => i.ns), ["c-ns"]);
	assert.equal(second.body.nextCursor, null);
	// 伪造/截断游标
	const bad = r.namespaces(settings, { cursor: `${first.body.nextCursor.slice(0, -2)}xx` });
	assert.equal(bad.status, 400);
	assert.equal(bad.body.error, "invalid-cursor");
	// 另一个实例 epoch 不同 → 游标失效
	const other = reader({ epoch: "epoch-2" });
	const stale = other.namespaces(settings, { cursor: first.body.nextCursor });
	assert.equal(stale.status, 400);
	assert.equal(stale.body.error, "invalid-cursor");
	for (const limit of ["0", "101", "abc", "-1"]) {
		const invalid = r.namespaces(settings, { limit });
		assert.equal(invalid.status, 400, limit);
		assert.equal(invalid.body.error, "invalid-limit");
	}
});

test("namespaces counts（fieldCount/overrideCount/deltaCount）与 describe 同源推导一致", () => {
	const schema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "string", meta: {} },
		3: { type: "string", meta: { default: "d" } },
		4: { type: "object", meta: {}, dict: { count: 1, value: 2, text: 3 } },
	}, 4);
	const settings = makeSettings([row({
		ns: "third-party-counts",
		schema,
		value: { count: "x", value: "y", text: "z" },
		base: { count: "a-base", value: "b-base", text: "d" },
		user: { count: "x" },
	})]);
	const r = reader();
	const item = r.namespaces(settings).body.items[0];
	const view = r.describe(settings, { ns: "third-party-counts" }).body.view;
	assert.equal(view.complete, true);
	let fieldCount = 0;
	let overrideCount = 0;
	let deltaCount = 0;
	const visit = (field) => {
		if (Array.isArray(field.children) && field.children.length > 0) {
			for (const child of field.children) visit(child);
			return;
		}
		fieldCount += 1;
		if (field.hasUserOverride === true) overrideCount += 1;
		if (field.source === "user" || field.source === "inherited") deltaCount += 1;
	};
	for (const field of view.fields) visit(field);
	assert.equal(item.fieldCount, fieldCount);
	assert.equal(item.overrideCount, overrideCount);
	assert.equal(item.deltaCount, deltaCount);
	assert.equal(fieldCount, 3);
	assert.equal(overrideCount, 1);
	assert.equal(deltaCount, 3);
});

test("容器来源聚合：user 缺失/非法时 object/array 均不猜 inherited（source unknown/hasUserOverride null），deltaCount/overrideCount 不虚增", () => {
	const schema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "object", meta: {}, dict: { title: 1 } },
		3: { type: "array", meta: {}, inner: 1 },
		4: { type: "object", meta: {}, dict: { nested: 2, tags: 3 } },
	}, 4);
	const makeRow = (ns, userMode) => {
		const base = row({
			ns,
			schema,
			value: { nested: { title: "v" }, tags: [] },
			base: { nested: { title: "b" }, tags: ["base-only"] },
			user: {},
			revision: 1,
			autoGenerate: false,
			applies: "live",
		});
		if (userMode === "missing") delete base.user;
		else base.user = [];
		return base;
	};
	for (const userMode of ["missing", "invalid"]) {
		const ns = `third-party-source-${userMode}`;
		const r = reader();
		const settings = makeSettings([makeRow(ns, userMode)]);
		const view = r.describe(settings, { ns }).body.view;
		assert.equal(view.complete, false, `${userMode}: user 层缺失/非法应不完整`);
		const nested = view.fields.find((f) => f.path.join(".") === "nested");
		const tags = view.fields.find((f) => f.path.join(".") === "tags");
		assert.equal(nested.source, "unknown", `${userMode}: object 不猜 inherited`);
		assert.equal(nested.hasUserOverride, null, `${userMode}: 无效 user 层 hasUserOverride 为 null`);
		assert.equal(tags.source, "unknown", `${userMode}: array 不猜 inherited`);
		assert.equal(tags.hasUserOverride, null, `${userMode}: 无效 user 层 hasUserOverride 为 null`);
		const title = nested.children.find((f) => f.path.join(".") === "nested.title");
		assert.equal(title.source, "unknown");
		assert.equal(title.hasUserOverride, null);
		assert.deepEqual(tags.children, [], "空有效数组不展开成员");
		const item = r.namespaces(settings).body.items.find((entry) => entry.ns === ns);
		assert.equal(item.overrideCount, 0, `${userMode}: 无 user 证据不得计覆盖`);
		assert.equal(item.deltaCount, 0, `${userMode}: 无效/缺失 user 层不得把父容器计入 delta`);
	}
});

test("分类元数据：已知自定义页/专用手机页明确标注；未知 autoGenerate:false 不伪造；动态专用命名空间生效", () => {
	const rows = [
		row({ ns: "web-search-deepseek", schema: envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict: { model: 1 } } }, 2) }),
		row({ ns: "plugin-market", schema: envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict: { x: 1 } } }, 2) }),
		row({ ns: "llm-custom", autoGenerate: false, schema: envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict: { x: 1 } } }, 2) }),
		row({ ns: "third-party-page", autoGenerate: false, schema: envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict: { x: 1 } } }, 2) }),
	];
	const r = reader();
	const { body } = r.namespaces(makeSettings(rows), { dedicatedNamespaces: ["llm-custom"] });
	const byNs = new Map(body.items.map((i) => [i.ns, i]));
	assert.equal(byNs.get("web-search-deepseek").desktopUi, "known");
	assert.equal(byNs.get("web-search-deepseek").editor, "desktop");
	assert.equal(byNs.get("plugin-market").editor, "dedicated");
	assert.equal(byNs.get("llm-custom").editor, "dedicated");
	assert.equal(byNs.get("llm-custom").readOnlyReason, "dedicated-page");
	assert.equal(byNs.get("third-party-page").desktopUi, "unknown");
	assert.equal(byNs.get("third-party-page").editor, "dynamic");
});

test("重复描述符 fail-closed：列表项只给错误原因，describe 返回 409 namespace-ambiguous", () => {
	const r = reader();
	const settings = makeSettings([row({ ns: "dup-ns" }), row({ ns: "dup-ns" })]);
	const listed = r.namespaces(settings);
	assert.equal(listed.status, 200);
	assert.equal(listed.body.items[0].readOnlyReason, "descriptor-duplicate");
	assert.equal(listed.body.items[0].fieldCount, 0);
	const described = r.describe(settings, { ns: "dup-ns" });
	assert.equal(described.status, 409);
	assert.equal(described.body.error, "namespace-ambiguous");
});

// ── 3. 字段投影：字段描述 / 来源 / 默认 / 复杂类型 ─────────────────────────

const richSchema = () => envelope({
	1: { type: "string", meta: {} },
	2: { type: "boolean", meta: { default: false } },
	3: { type: "number", meta: { min: 1, max: 10, step: 1, default: 5, required: true } },
	4: { type: "string", meta: { default: "flash" } },
	5: { type: "custom", meta: {} },
	6: { type: "const", meta: { description: "低" }, value: "low" },
	7: { type: "const", meta: { description: "高" }, value: "high" },
	8: { type: "union", meta: {}, list: [6, 7] },
	9: { type: "string", meta: {} },
	10: { type: "array", meta: {}, inner: 9 },
	11: { type: "string", meta: {} },
	12: { type: "dict", meta: {}, inner: 11 },
	13: { type: "object", meta: {}, dict: { title: 1 } },
	14: { type: "array", meta: {}, inner: 13 },
	15: { type: "object", meta: {}, dict: {
		title: 1, enabled: 2, count: 3, model: 4, mode: 5, level: 8, tags: 10, labels: 12, entries: 14,
	} },
}, 15);

test("describe：字段类型/约束/enum options/嵌套 object-array-dict；未知形状只读占位（无值）", () => {
	const r = reader();
	const rowData = row({
		ns: "third-party-rich",
		schema: richSchema(),
		value: {
			title: "hello", enabled: true, count: 7, model: "pro", mode: "do-not-show", level: "high",
			tags: ["a", "b"], labels: { routeA: "value-a" }, entries: [{ title: "nested" }],
		},
		base: { title: "old", enabled: false, count: 5, model: "flash", tags: ["a"] },
		user: { title: "hello", count: 7 },
	});
	const { status, body } = r.describe(makeSettings([rowData]), { ns: "third-party-rich" });
	assert.equal(status, 200);
	const view = body.view;
	assert.equal(view.complete, false, "含未知形状/被策略拒绝字段的结构投影不完整，不得标 complete:true");
	assert.equal(view.readOnlyReason, "projection-incomplete");
	assert.equal(view.autoGenerate, false);
	assert.equal(view.desktopUi, "unknown");
	assert.equal(view.applies, "reportedLive");
	const fields = view.fields;
	const title = fields.find((f) => f.path.join(".") === "title");
	assert.equal(title.kind, "string");
	assert.equal(title.value, "hello");
	assert.equal(title.source, "user");
	assert.equal(title.hasUserOverride, true);
	assert.equal(title.defaultValue, undefined);
	const count = fields.find((f) => f.path.join(".") === "count");
	assert.equal(count.kind, "integer");
	assert.deepEqual(count.constraints, { min: 1, max: 10, step: 1, required: true });
	assert.equal(count.value, 7);
	assert.equal(count.source, "user");
	assert.equal(count.defaultValue, 5);
	assert.equal(count.inheritedValue, 5);
	const model = fields.find((f) => f.path.join(".") === "model");
	assert.equal(model.source, "inherited", "base 层拥有路径即 inherited，即使值等于 schema 默认");
	assert.equal(model.hasUserOverride, false);
	const enabled = fields.find((f) => f.path.join(".") === "enabled");
	assert.equal(enabled.value, true);
	assert.equal(enabled.source, "inherited");
	const level = fields.find((f) => f.path.join(".") === "level");
	assert.equal(level.kind, "enum");
	assert.deepEqual(level.options, [{ value: "low", label: "低" }, { value: "high", label: "高" }]);
	assert.equal(level.value, "high");
	const tags = fields.find((f) => f.path.join(".") === "tags");
	assert.equal(tags.kind, "array");
	assert.equal(tags.item.kind, "string");
	assert.deepEqual(tags.children.map((c) => [c.path.join("."), c.value]), [["tags.0", "a"], ["tags.1", "b"]]);
	const labels = fields.find((f) => f.path.join(".") === "labels");
	assert.equal(labels.kind, "dict");
	assert.equal(labels.readable, false, "自由 dict 默认策略拒绝，不展开值");
	assert.equal(labels.readOnlyReason, "policy-denied");
	assert.equal(labels.children, undefined);
	assert.equal(labels.item, undefined);
	const entries = fields.find((f) => f.path.join(".") === "entries");
	assert.equal(entries.kind, "array");
	assert.equal(entries.children[0].kind, "object");
	assert.equal(entries.children[0].children[0].path.join("."), "entries.0.title");
	assert.equal(entries.children[0].children[0].value, "nested");
	const mode = fields.find((f) => f.path.join(".") === "mode");
	assert.equal(mode.kind, "unsupported");
	assert.equal(mode.readable, false);
	assert.equal(mode.readOnlyReason, "unsupported-shape");
	assert.equal(mode.value, undefined);
	const raw = JSON.stringify(body);
	assert.equal(raw.includes("do-not-show"), false, "未知形状字段的值不得下发");
	assert.equal(raw.includes("value-a"), false, "自由 dict 的值/键不得下发");
	assert.equal(raw.includes("routeA"), false);
	// 字段 ID：不透明、同快照重读稳定、随 revision 变化
	const again = r.describe(makeSettings([rowData]), { ns: "third-party-rich" }).body.view.fields;
	assert.equal(again.find((f) => f.path.join(".") === "title").fieldId, title.fieldId);
	assert.match(title.fieldId, /^f_[0-9a-f]{24}$/);
	const changed = r.describe(makeSettings([{ ...rowData, revision: 5 }]), { ns: "third-party-rich" }).body.view.fields;
	assert.notEqual(changed.find((f) => f.path.join(".") === "title").fieldId, title.fieldId);
});

test("来源判定：user own-property → user；base 路径存在 → inherited（即使等于默认）；证据不足/层非法 → unknown/null", () => {
	const schema = envelope({
		1: { type: "number", meta: { default: 0 } },
		2: { type: "boolean", meta: { default: false } },
		3: { type: "string", meta: { default: "x" } },
		4: { type: "object", meta: {}, dict: { count: 1, enabled: 2, title: 3, other: 1 } },
	}, 4);
	const r = reader();
	const mk = (rowData) => r.describe(makeSettings([rowData]), { ns: "third-party-zero" }).body.view.fields;
	const withLayers = mk(row({
		ns: "third-party-zero", schema,
		value: { count: 0, enabled: false, title: "y" },
		base: { count: 0, enabled: false, title: "x" },
		user: { title: "y" },
	}));
	const zero = withLayers.find((f) => f.path.join(".") === "count");
	const off = withLayers.find((f) => f.path.join(".") === "enabled");
	const text = withLayers.find((f) => f.path.join(".") === "title");
	const missing = withLayers.find((f) => f.path.join(".") === "other");
	assert.equal(zero.source, "inherited", "base=0 与默认相等也不能按值相等判 default");
	assert.equal(off.source, "inherited");
	assert.equal(text.source, "user");
	assert.equal(text.hasUserOverride, true);
	assert.equal(missing.value, undefined);
	assert.equal(zero.value, 0);
	assert.equal(off.value, false);
	const unknown = mk(row({ ns: "third-party-zero", schema, value: { count: 1 }, omitLayers: true }));
	const unknownZero = unknown.find((f) => f.path.join(".") === "count");
	assert.equal(unknownZero.source, "unknown");
	assert.equal(unknownZero.hasUserOverride, null);
	// base 存在但路径缺失、user 层合法且无路径：有 schema 默认才判 default。
	const defaults = mk(row({ ns: "third-party-zero", schema, value: { count: 0 }, base: {}, user: {} }));
	assert.equal(defaults.find((f) => f.path.join(".") === "count").source, "default");
	assert.equal(defaults.find((f) => f.path.join(".") === "count").hasUserOverride, false);
	// base 层缺失（旧宿主/形状漂移）→ 证据不足 unknown，不猜 default。
	const noBaseRow = row({ ns: "third-party-zero", schema, value: { count: 1 }, user: {} });
	delete noBaseRow.base;
	const noBase = mk(noBaseRow).find((f) => f.path.join(".") === "count");
	assert.equal(noBase.source, "unknown");
	assert.equal(noBase.hasUserOverride, false);
	// user 层缺失 → hasUserOverride=null、source=unknown（即使 base 有值也不能证明无用户覆盖）。
	const noUserRow = row({ ns: "third-party-zero", schema, value: { count: 1 }, base: { count: 1 } });
	delete noUserRow.user;
	const noUser = mk(noUserRow).find((f) => f.path.join(".") === "count");
	assert.equal(noUser.source, "unknown");
	assert.equal(noUser.hasUserOverride, null);
	// 层形状非法 → hasUserOverride=null，不输出 inheritedValue。
	const badUser = mk(row({ ns: "third-party-zero", schema, value: { count: 1 }, base: { count: 0 }, user: ["bad"] })).find((f) => f.path.join(".") === "count");
	assert.equal(badUser.source, "unknown");
	assert.equal(badUser.hasUserOverride, null);
	assert.equal(badUser.inheritedValue, undefined);
	const badBase = mk(row({ ns: "third-party-zero", schema, value: { count: 1 }, base: "bad", user: {} })).find((f) => f.path.join(".") === "count");
	assert.equal(badBase.source, "unknown");
	assert.equal(badBase.hasUserOverride, false);
	// user 层 own-property 可独立证明 user（base 缺失也不掩盖）。
	const userOnlyRow = row({ ns: "third-party-zero", schema, value: { count: 1 }, user: { count: 1 } });
	delete userOnlyRow.base;
	const userOnly = mk(userOnlyRow).find((f) => f.path.join(".") === "count");
	assert.equal(userOnly.source, "user");
	assert.equal(userOnly.hasUserOverride, true);
});

// ── 4. 脱敏与安全负例 ───────────────────────────────────────────────────────

test("secret / credential-ref：只给 configured，不含 value/default/inherited/来源/长度；schema 默认与 base/user 值不旁路", () => {
	const schema = envelope({
		1: { type: "string", meta: { role: "secret", default: "sk-default-LEAK-1" } },
		2: { type: "string", meta: { role: "credential-ref", default: "DSH_ENV_LEAK" } },
		3: { type: "string", meta: {} },
		4: { type: "object", meta: {}, dict: { apiKey: 1, apiKeyEnv: 2, model: 3 } },
	}, 4);
	const r = reader();
	const { body } = r.describe(makeSettings([row({
		ns: "web-search-deepseek", schema,
		value: { apiKey: "sk-VALUE-LEAK-2", apiKeyEnv: "REF_LEAK-3", model: "m" },
		base: { apiKey: "sk-BASE-LEAK-4", apiKeyEnv: "BASE_REF_LEAK-5", model: "m" },
		user: { apiKey: "sk-USER-LEAK-6" },
		secrets: [{ path: ["apiKey"], set: true }, { path: ["apiKeyEnv"], set: false }],
	})]), { ns: "web-search-deepseek" });
	const key = findField(body.view.fields, ["apiKey"]);
	const ref = findField(body.view.fields, ["apiKeyEnv"]);
	assert.equal(key.role, "secret");
	assert.equal(key.configured, true);
	assert.equal(ref.role, "credential-ref");
	// 真实 DSH 0.3.0-rc.4 的 describe.secrets 侧车只为 role=secret 生成，不含 credential-ref；
	// 直接 reader 投影无法同步调用 credentials.describe，configured 必须为 null，HTTP describe 路由再异步补全。
	assert.equal(ref.configured, null);
	for (const field of [key, ref]) {
		for (const forbidden of ["value", "defaultValue", "inheritedValue", "source", "hasUserOverride", "length", "masked", "ref"]) {
			assert.equal(Object.hasOwn(field, forbidden), false, `${field.path.join(".")} 不得含 ${forbidden}`);
		}
	}
	// 缺失 secret 槽位 → configured:null（未知不是未设置）
	const missing = r.describe(makeSettings([row({ ns: "web-search-deepseek", schema, value: { model: "m" }, secrets: [] })]), { ns: "web-search-deepseek" }).body.view.fields;
	assert.equal(findField(missing, ["apiKey"]).configured, null);
	const raw = JSON.stringify(body);
	for (const leaked of ["sk-default-LEAK", "sk-VALUE-LEAK", "sk-BASE-LEAK", "sk-USER-LEAK", "DSH_ENV_LEAK", "REF_LEAK", "BASE_REF_LEAK"]) {
		assert.equal(raw.includes(leaked), false, `不得泄漏 ${leaked}`);
	}
	assert.equal(findField(body.view.fields, ["model"]).value, "m");
});

test("hidden / 业务对象：只给安全占位与只读原因，不展开子树/值；敏感嵌套值不泄漏", () => {
	const schema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "dict", meta: {}, inner: 1 },
		3: { type: "object", meta: {}, dict: { token: 1, description: 1 } },
		4: { type: "array", meta: {}, inner: 3 },
		5: { type: "object", meta: {}, dict: { accounts: 4, teams: 4, headers: 2, secretMode: 1, name: 1 } },
		6: { type: "string", meta: { hidden: true } },
		7: { type: "object", meta: {}, dict: { accounts: 4, teams: 4, headers: 2, secretMode: 6, name: 1 } },
	}, 7);
	const r = reader();
	const { body } = r.describe(makeSettings([row({
		ns: "third-party-hidden", schema,
		value: {
			accounts: [{ token: "TOKEN-ACCOUNT-LEAK", description: "acct" }],
			teams: [{ token: "TOKEN-TEAM-LEAK" }],
			headers: { x: "Bearer HEADER-LEAK" },
			secretMode: "HIDDEN-LEAK",
			name: "visible",
		},
	})]), { ns: "third-party-hidden" });
	const fields = body.view.fields;
	const accounts = fields.find((f) => f.path.join(".") === "accounts");
	const teams = fields.find((f) => f.path.join(".") === "teams");
	const headers = fields.find((f) => f.path.join(".") === "headers");
	const secretMode = fields.find((f) => f.path.join(".") === "secretMode");
	const name = fields.find((f) => f.path.join(".") === "name");
	assert.equal(accounts.businessObject, true);
	assert.equal(accounts.readable, false);
	assert.equal(accounts.readOnlyReason, "business-object");
	assert.equal(accounts.children, undefined);
	assert.equal(teams.businessObject, true);
	assert.equal(headers.hidden, false);
	assert.equal(headers.readable, false);
	assert.equal(headers.readOnlyReason, "policy-denied");
	assert.equal(headers.children, undefined);
	assert.equal(secretMode.hidden, true);
	assert.equal(secretMode.readOnlyReason, "hidden");
	assert.equal(secretMode.description, "");
	assert.equal(name.value, "visible");
	assert.equal(body.view.complete, false);
	const raw = JSON.stringify(body);
	for (const leaked of ["TOKEN-ACCOUNT-LEAK", "TOKEN-TEAM-LEAK", "HEADER-LEAK", "HIDDEN-LEAK"]) {
		assert.equal(raw.includes(leaked), false, `不得泄漏 ${leaked}`);
	}
});

test("显式版本化策略表：未标 role=secret 的敏感键与自由字典 fail-closed（覆盖 WorkBuddy/Codex 真实形状）", () => {
	const schema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "dict", meta: {}, inner: 1 },
		3: { type: "array", meta: {}, inner: 1 },
		4: { type: "number", meta: {} },
		5: { type: "object", meta: {}, dict: { memberAccountIds: 3, maxAccounts: 4 } },
		6: { type: "object", meta: {}, dict: { pool: 5 } },
		7: { type: "boolean", meta: {} },
		8: { type: "object", meta: {}, dict: {
			clientSecret: 1, httpHeaders: 2, trustedHosts: 3, host: 1, relativePath: 1,
			regions: 6, autoReviewDisclosureAcknowledged: 7, env: 2, normal: 1, maxTokens: 4,
		} },
	}, 8);
	const r = reader();
	const { body } = r.describe(makeSettings([row({
		ns: "dsh-connect-workbuddy",
		schema,
		value: {
			clientSecret: "CS-LEAK-SENTINEL",
			httpHeaders: { Authorization: "Bearer HTTP-HEADER-LEAK" },
			trustedHosts: ["TRUSTED-HOST-LEAK"],
			host: "192.168.1.20:3080",
			relativePath: "../secrets/REL-PATH-LEAK.txt",
			regions: { pool: { memberAccountIds: ["MEMBER-ACCOUNT-LEAK"], maxAccounts: 2 } },
			autoReviewDisclosureAcknowledged: true,
			env: { PRIVATE_VAR: "PRIVATE-VAR-LEAK", alice: "ALICE-VALUE-LEAK" },
			normal: "visible-normal",
			maxTokens: 5,
		},
	})]), { ns: "dsh-connect-workbuddy" });
	const fields = body.view.fields;
	const byPath = (path) => findField(fields, path);
	for (const path of [
		["clientSecret"], ["httpHeaders"], ["trustedHosts"], ["host"], ["relativePath"],
		["regions", "pool", "memberAccountIds"], ["autoReviewDisclosureAcknowledged"], ["env"],
	]) {
		const field = byPath(path);
		assert.ok(field, `${path.join(".")} 应存在安全占位`);
		assert.equal(field.readable, false, `${path.join(".")} 必须策略拒绝不可读`);
		assert.equal(field.readOnlyReason, "policy-denied", path.join("."));
		assert.equal(field.value, undefined, path.join("."));
		assert.equal(field.defaultValue, undefined, path.join("."));
		assert.equal(field.inheritedValue, undefined, path.join("."));
		assert.equal(field.children, undefined, path.join("."));
		assert.equal(field.risk, "blocked", path.join("."));
	}
	assert.equal(byPath(["env"]).item, undefined, "自由字典不展开模板/键");
	assert.equal(byPath(["normal"]).value, "visible-normal");
	assert.equal(byPath(["maxTokens"]).value, 5, "maxTokens 是安全数值字段，不被 token 规则误伤");
	assert.equal(byPath(["regions", "pool", "maxAccounts"]).value, 2);
	assert.equal(body.view.complete, false);
	assert.equal(body.view.readOnlyReason, "projection-incomplete");
	const raw = JSON.stringify(body);
	for (const leaked of [
		"CS-LEAK-SENTINEL", "HTTP-HEADER-LEAK", "TRUSTED-HOST-LEAK", "192.168.1.20",
		"REL-PATH-LEAK", "MEMBER-ACCOUNT-LEAK", "PRIVATE_VAR", "PRIVATE-VAR-LEAK", "alice", "ALICE-VALUE-LEAK",
	]) {
		assert.equal(raw.includes(leaked), false, `不得泄漏 ${leaked}`);
	}
});

test("P1 敏感键矩阵：旧 DENY_KEY_NAMES 全部 + 单复数/大小写/分隔符/小写拼接均 fail-closed、无值无哨兵", () => {
	const keys = [
		"key", "apiKey", "apikey", "API_KEY", "api-key", "api_key", "apiKeys", "apikeys",
		"secret", "clientSecret", "clientsecret", "client_secret", "secrets",
		"token", "accessToken", "accesstoken", "access_token", "refreshToken", "refreshtoken",
		"sessionToken", "sessiontoken", "bearerToken", "bearertoken", "apiToken", "apitoken",
		"password", "passwd", "passphrase", "authorization", "cookie", "cookies", "credential", "credentials",
		"privateKey", "privatekey", "apiKeyEnv", "apikeyenv",
	];
	const dict = { model: 1 };
	const value = { model: "safe-model" };
	keys.forEach((key, i) => {
		dict[key] = 1;
		value[key] = `SENSITIVE-KEY-SENTINEL-${i}`;
	});
	const schema = envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict } }, 2);
	const { body } = reader().describe(makeSettings([row({ ns: "third-party-key-matrix", schema, value })]), { ns: "third-party-key-matrix" });
	for (const key of keys) {
		const field = body.view.fields.find((f) => f.path.length === 1 && f.path[0] === key);
		assert.ok(field, `missing ${key}`);
		assert.equal(field.readable, false, key);
		assert.equal(field.readOnlyReason, "policy-denied", key);
		assert.equal(field.value, undefined, key);
		assert.equal(field.defaultValue, undefined, key);
		assert.equal(field.inheritedValue, undefined, key);
		assert.equal(field.children, undefined, key);
		assert.ok(field.riskReasons.includes("sensitivePolicy"), `${key}: ${JSON.stringify(field.riskReasons)}`);
		assert.equal(JSON.stringify(body).includes(value[key]), false, `sentinel leaked for ${key}`);
	}
	const normal = body.view.fields.find((f) => f.path.join(".") === "model");
	assert.equal(normal.readable, true);
	assert.equal(normal.value, "safe-model");
	assert.equal(body.view.complete, false);
});

test("P1 敏感键变体矩阵：headers/hosts/url/path/memberAccountIds/自动披露确认等拼接形式全部拒绝", () => {
	const keys = [
		"headers", "httpHeaders", "httpheaders", "X-API-Key", "requestHeaders", "requestheaders",
		"accountRequestHeaders", "trustedHosts", "trustedhosts", "trusted_hosts", "host", "hostname",
		"hostPort", "port", "baseURL", "baseurl", "base_url", "relativePath", "relativepath", "relative_path",
		"path", "cwd", "file", "filePath", "endpoint", "origin", "proxy", "address",
		"memberAccountIds", "memberaccountids", "member_account_ids", "accountIds", "accountids",
		"account_id", "autoReviewDisclosureAcknowledged", "autoreviewdisclosureacknowledged",
		"auto_review_disclosure_acknowledged",
	];
	const dict = { model: 1 };
	const value = { model: "safe-model" };
	keys.forEach((key, i) => {
		dict[key] = 1;
		value[key] = `VARIANT-SENTINEL-${i}`;
	});
	const schema = envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict } }, 2);
	const { body } = reader().describe(makeSettings([row({ ns: "third-party-key-variants", schema, value })]), { ns: "third-party-key-variants" });
	for (const key of keys) {
		const field = body.view.fields.find((f) => f.path.length === 1 && f.path[0] === key);
		assert.ok(field, key);
		assert.equal(field.readable, false, key);
		assert.equal(field.readOnlyReason, "policy-denied", key);
		assert.equal(field.value, undefined, key);
		assert.equal(field.defaultValue, undefined, key);
		assert.equal(field.inheritedValue, undefined, key);
		assert.ok(field.riskReasons.includes("sensitivePolicy"), `${key}: ${JSON.stringify(field.riskReasons)}`);
		assert.equal(JSON.stringify(body).includes(value[key]), false, `sentinel leaked for ${key}`);
	}
	assert.equal(body.view.complete, false);
});

test("P1 closed-world：未列入显式安全 allowlist 的静态键默认不可读（unclassifiedKey）", () => {
	const keys = ["mysteryField", "fooBar", "harmlessLooking", "customThing", "unlistedSetting"];
	const dict = { model: 1 };
	const value = { model: "safe-model" };
	keys.forEach((key, i) => {
		dict[key] = 1;
		value[key] = `UNCLASSIFIED-SENTINEL-${i}`;
	});
	const schema = envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict } }, 2);
	const { body } = reader().describe(makeSettings([row({ ns: "third-party-closed-world", schema, value })]), { ns: "third-party-closed-world" });
	for (const key of keys) {
		const field = body.view.fields.find((f) => f.path.length === 1 && f.path[0] === key);
		assert.ok(field, key);
		assert.equal(field.readable, false, key);
		assert.equal(field.readOnlyReason, "policy-denied", key);
		assert.equal(field.value, undefined, key);
		assert.ok(field.riskReasons.includes("unclassifiedKey"), `${key}: ${JSON.stringify(field.riskReasons)}`);
		assert.equal(JSON.stringify(body).includes(value[key]), false, `sentinel leaked for ${key}`);
	}
	assert.equal(body.view.fields.find((f) => f.path.join(".") === "model").readable, true);
	assert.equal(body.view.complete, false);
});

test("P3 Unicode/非 ASCII 键不剥除成别名：titleπ / 全角 ｔｉｔｌｅ / 组合字符均不匹配 ASCII allowlist", () => {
	const dict = { title: 1, "titleπ": 1, "ｔｉｔｌｅ": 1, "title\u0301": 1 };
	const value = {
		title: "safe",
		"titleπ": "UNICODE-ALIAS-PI-LEAK",
		"ｔｉｔｌｅ": "UNICODE-FULLWIDTH-LEAK",
		"title\u0301": "UNICODE-COMBINING-LEAK",
	};
	const schema = envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict } }, 2);
	const { body } = reader().describe(makeSettings([row({ ns: "third-party-unicode-keys", schema, value })]), { ns: "third-party-unicode-keys" });
	assert.equal(body.view.complete, false);
	const title = body.view.fields.find((field) => field.path.length === 1 && field.path[0] === "title");
	assert.equal(title.readable, true);
	assert.equal(title.value, "safe");
	const denied = body.view.fields.filter((item) => item.readable === false);
	assert.equal(denied.length, 3);
	for (const field of denied) {
		assert.equal(field.readOnlyReason, "policy-denied");
		assert.equal(field.value, undefined);
		assert.equal(field.path.join("."), "*");
		assert.ok(field.riskReasons.includes("unclassifiedKey"), JSON.stringify(field.riskReasons));
	}
	const raw = JSON.stringify(body);
	for (const leaked of ["UNICODE-ALIAS-PI-LEAK", "UNICODE-FULLWIDTH-LEAK", "UNICODE-COMBINING-LEAK", "titleπ", "ｔｉｔｌｅ", "title\u0301"]) {
		assert.equal(raw.includes(leaked), false, leaked);
	}
});

test("P3 maxTokens 例外仅限 number/integer 节点；同名字符串节点仍按敏感键拒绝", () => {
	const numericSchema = envelope({ 1: { type: "number", meta: { min: 0, max: 100000, step: 1 } }, 2: { type: "object", meta: {}, dict: { maxTokens: 1 } } }, 2);
	const numeric = reader().describe(makeSettings([row({ ns: "third-party-maxtokens-num", schema: numericSchema, value: { maxTokens: 4096 } })]), { ns: "third-party-maxtokens-num" });
	const numericField = numeric.body.view.fields.find((field) => field.path.join(".") === "maxTokens");
	assert.equal(numericField.readable, true);
	assert.equal(numericField.value, 4096);
	const stringSchema = envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict: { maxTokens: 1 } } }, 2);
	const stringRow = reader().describe(makeSettings([row({ ns: "third-party-maxtokens-str", schema: stringSchema, value: { maxTokens: "SECRET-MAXTOKENS-STRING-LEAK" } })]), { ns: "third-party-maxtokens-str" });
	const stringField = stringRow.body.view.fields.find((field) => field.path.join(".") === "maxTokens");
	assert.equal(stringField.readable, false);
	assert.equal(stringField.readOnlyReason, "policy-denied");
	assert.equal(stringField.value, undefined);
	assert.ok(stringField.riskReasons.includes("sensitivePolicy"));
	assert.equal(JSON.stringify(stringRow.body).includes("SECRET-MAXTOKENS-STRING-LEAK"), false);
});

test("P3 继承值清洗失败独立标记 incomplete：默认值安全时 base 路径/URL 仍不输出且不得 complete:true", () => {
	const schema = envelope({
		1: { type: "object", meta: {}, dict: { model: 2, name: 2 } },
		2: { type: "string", meta: { default: "safe-default" } },
	}, 1);
	const view = reader().describe(makeSettings([row({
		ns: "third-party-inherited-scrub",
		schema,
		value: { model: "safe-actual", name: "safe-name" },
		base: { model: "https://user:pass@INHERITED-SCRUB-LEAK.example/x", name: "safe-base-name" },
		user: { model: "safe-actual" },
	})]), { ns: "third-party-inherited-scrub" }).body.view;
	const model = view.fields.find((field) => field.path.join(".") === "model");
	assert.equal(view.complete, false, "base 继承值清洗失败必须标 incomplete");
	assert.equal(model.readable, true);
	assert.equal(model.value, "safe-actual");
	assert.equal(model.defaultValue, "safe-default");
	assert.equal(model.inheritedValue, undefined, "未通过清洗的继承值不得输出");
	assert.ok(model.source === "user");
	const name = view.fields.find((field) => field.path.join(".") === "name");
	assert.equal(name.inheritedValue, "safe-base-name");
	const raw = JSON.stringify(view);
	assert.equal(raw.includes("INHERITED-SCRUB-LEAK"), false);
	assert.equal(raw.includes("user:pass"), false);
});

test("P1 根节点 meta.hidden 先检查：complete:false、空字段、稳定原因、不展开且不用动态标题", () => {
	const schema = envelope({
		1: { type: "object", meta: { hidden: true, title: "HIDDEN-ROOT-TITLE-LEAK", description: "HIDDEN-ROOT-DESC-LEAK" }, dict: { model: 2 } },
		2: { type: "string", meta: {} },
	}, 1);
	const r = reader();
	const settings = makeSettings([row({ ns: "third-party-root-hidden", schema, value: { model: "HIDDEN-ROOT-VALUE-LEAK" } })]);
	const { body } = r.describe(settings, { ns: "third-party-root-hidden" });
	assert.equal(body.view.complete, false);
	assert.equal(body.view.readOnlyReason, "hidden-root");
	assert.deepEqual(body.view.fields, []);
	assert.equal(body.view.title, "third-party-root-hidden");
	const item = r.namespaces(settings).body.items.find((entry) => entry.ns === "third-party-root-hidden");
	assert.equal(item.readOnlyReason, "hidden-root");
	assert.equal(item.fieldCount, 0);
	assert.equal(item.overrideCount, 0);
	assert.equal(item.deltaCount, 0);
	const raw = JSON.stringify(body);
	for (const leaked of ["HIDDEN-ROOT-TITLE-LEAK", "HIDDEN-ROOT-DESC-LEAK", "HIDDEN-ROOT-VALUE-LEAK"]) {
		assert.equal(raw.includes(leaked), false, leaked);
	}
});

test("P1 union 枚举分支任一 hidden/secret/credential-ref/策略拒绝 → 整字段只读降级并标 incomplete", () => {
	const cases = [
		{ name: "hidden-branch", branchMeta: { hidden: true }, value: "HIDDEN-BRANCH-LEAK" },
		{ name: "secret-branch", branchMeta: { role: "secret" }, value: "SECRET-BRANCH-LEAK" },
		{ name: "credential-ref-branch", branchMeta: { role: "credential-ref" }, value: "CRED-BRANCH-LEAK" },
		{ name: "policy-branch", branchMeta: {}, value: "../UNION-POLICY-PATH-LEAK" },
	];
	for (const item of cases) {
		const schema = envelope({
			1: { type: "const", meta: { description: "低" }, value: "low" },
			2: { type: "const", meta: { description: "高", ...item.branchMeta }, value: item.value },
			3: { type: "union", meta: {}, list: [1, 2] },
			4: { type: "object", meta: {}, dict: { level: 3 } },
		}, 4);
		const { body } = reader().describe(makeSettings([row({ ns: "third-party-union", schema, value: { level: "low" } })]), { ns: "third-party-union" });
		const field = body.view.fields.find((f) => f.path.join(".") === "level");
		assert.ok(field, item.name);
		assert.equal(field.readable, false, item.name);
		assert.equal(field.readOnlyReason, "policy-denied", item.name);
		assert.equal(field.value, undefined, item.name);
		assert.equal(field.options, undefined, item.name);
		assert.ok(field.riskReasons.includes("unionBranchPolicy"), `${item.name}: ${JSON.stringify(field.riskReasons)}`);
		assert.equal(body.view.complete, false, item.name);
		assert.equal(JSON.stringify(body).includes(item.value), false, item.name);
	}
});

test("P2 object 分支层形状校验：value/base/user 在对象路径非普通对象 → shape-mismatch 只读占位不 complete", () => {
	const schema = envelope({
		1: { type: "object", meta: {}, dict: { nested: 2 } },
		2: { type: "object", meta: {}, dict: { count: 3 } },
		3: { type: "number", meta: {} },
	}, 1);
	const cases = [
		{ value: { nested: "not-an-object" }, base: { nested: { count: 1 } }, user: {} },
		{ value: { nested: { count: 1 } }, base: { nested: "bad-base-object" }, user: {} },
		{ value: { nested: { count: 1 } }, base: { nested: { count: 1 } }, user: { nested: ["bad-user-object"] } },
	];
	for (const item of cases) {
		const r = reader();
		const { body } = r.describe(makeSettings([row({ ns: "third-party-object-shape", schema, ...item })]), { ns: "third-party-object-shape" });
		const nested = body.view.fields.find((f) => f.path.join(".") === "nested");
		assert.equal(nested.kind, "object");
		assert.equal(nested.readable, false);
		assert.equal(nested.readOnlyReason, "shape-mismatch");
		assert.equal(nested.children, undefined);
		assert.ok(nested.riskReasons.includes("shapeMismatch"));
		assert.equal(body.view.complete, false);
	}
});

test("P2 缺失/非法层与默认值/继承值清洗失败同步标 incomplete；complete 不是写授权", () => {
	const schema = envelope({
		1: { type: "object", meta: {}, dict: { model: 2 } },
		2: { type: "string", meta: { default: "/home/mark/DEFAULT-SCRUB-LEAK" } },
		3: { type: "object", meta: {}, dict: { model: 2 } },
	}, 3);
	const r = reader();
	const missingLayers = r.describe(makeSettings([row({ ns: "third-party-incomplete", schema, value: { model: "safe" }, omitLayers: true })]), { ns: "third-party-incomplete" }).body.view;
	assert.equal(missingLayers.complete, false);
	assert.equal(missingLayers.readOnlyReason, "projection-incomplete");
	assert.equal(missingLayers.fields.find((f) => f.path.join(".") === "model").readable, true);
	const badBaseRow = row({ ns: "third-party-incomplete", schema, value: { model: "safe" }, base: "bad", user: {} });
	const badBase = r.describe(makeSettings([badBaseRow]), { ns: "third-party-incomplete" }).body.view;
	assert.equal(badBase.complete, false);
	const badDefault = r.describe(makeSettings([row({ ns: "third-party-incomplete", schema, value: { model: "safe" }, base: {}, user: {} })]), { ns: "third-party-incomplete" }).body.view;
	assert.equal(badDefault.complete, false, "默认值清洗失败也必须标 incomplete");
	assert.equal(badDefault.fields.find((f) => f.path.join(".") === "model").defaultValue, undefined);
	assert.equal(JSON.stringify(badDefault).includes("DEFAULT-SCRUB-LEAK"), false);
	// 即使 complete:true，本切片也没有写能力；writable 恒 false、features 写位恒 false。
	assert.equal(badDefault.fields.find((f) => f.path.join(".") === "model").writable, false);
});

test("hidden/业务对象先于 secret 分支：role=secret+hidden 不得返回状态/原始描述/默认/引用名", () => {
	const schema = envelope({
		1: { type: "string", meta: {
			role: "secret", hidden: true,
			title: "API 密钥 sk-TITLE-LEAK",
			description: "参考 DEEPSEEK_API_KEY，路径 /home/mark/HIDDEN-DESC-LEAK",
			default: "sk-HIDDEN-DEFAULT-LEAK",
		} },
		2: { type: "string", meta: {
			role: "credential-ref", hidden: true,
			description: "ENV_REF_HIDDEN_LEAK",
		} },
		3: { type: "string", meta: { role: "secret" } },
		4: { type: "object", meta: {}, dict: { apiKey: 3 } },
		5: { type: "object", meta: {}, dict: { secretHidden: 1, credentialHidden: 2, accounts: 4, name: 6 } },
		6: { type: "string", meta: {} },
	}, 5);
	const r = reader();
	const { body } = r.describe(makeSettings([row({
		ns: "third-party-hidden-secret",
		schema,
		value: { secretHidden: "SECRET-HIDDEN-VALUE-LEAK", credentialHidden: "CRED-HIDDEN-LEAK", accounts: { apiKey: "BIZ-SECRET-LEAK" }, name: "visible" },
		secrets: [{ path: ["secretHidden"], set: true }, { path: ["credentialHidden"], set: false }],
	})]), { ns: "third-party-hidden-secret" });
	const fields = body.view.fields;
	for (const path of [["secretHidden"], ["credentialHidden"]]) {
		const field = findField(fields, path);
		assert.ok(field);
		assert.equal(field.hidden, true, path.join("."));
		assert.equal(field.readable, false, path.join("."));
		assert.equal(field.readOnlyReason, "hidden", path.join("."));
		assert.equal(field.description, "", "hidden secret 不返回原始描述");
		assert.equal(Object.hasOwn(field, "configured"), false, "hidden 节点不返回 secret 状态");
		assert.equal(field.value, undefined);
		assert.equal(field.defaultValue, undefined);
		assert.equal(field.inheritedValue, undefined);
	}
	const accounts = findField(fields, ["accounts"]);
	assert.equal(accounts.businessObject, true);
	assert.equal(accounts.readable, false);
	assert.equal(accounts.children, undefined, "业务对象先于 secret 子项，不展开");
	assert.equal(findField(fields, ["name"]).value, "visible");
	const raw = JSON.stringify(body);
	for (const leaked of [
		"sk-TITLE-LEAK", "DEEPSEEK_API_KEY", "HIDDEN-DESC-LEAK", "sk-HIDDEN-DEFAULT-LEAK",
		"ENV_REF_HIDDEN_LEAK", "SECRET-HIDDEN-VALUE-LEAK", "CRED-HIDDEN-LEAK", "BIZ-SECRET-LEAK",
	]) {
		assert.equal(raw.includes(leaked), false, `不得泄漏 ${leaked}`);
	}
});

test("对象父级不旁路：父对象不下发原值，只暴露安全子字段/拒绝子占位", () => {
	const schema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "string", meta: {} },
		3: { type: "string", meta: { role: "secret" } },
		4: { type: "object", meta: {}, dict: { title: 1, clientSecret: 2, apiKey: 3 } },
		5: { type: "object", meta: {}, dict: { nested: 4 } },
	}, 5);
	const r = reader();
	const { body } = r.describe(makeSettings([row({
		ns: "third-party-parent",
		schema,
		value: { nested: { title: "safe-child", clientSecret: "PARENT-SENTINEL-CLIENT-LEAK", apiKey: "PARENT-SENTINEL-SECRET-LEAK" } },
		secrets: [{ path: ["nested", "apiKey"], set: true }],
	})]), { ns: "third-party-parent" });
	const nested = findField(body.view.fields, ["nested"]);
	assert.equal(Object.hasOwn(nested, "value"), false, "父对象不得带原值");
	assert.equal(findField(body.view.fields, ["nested", "title"]).value, "safe-child");
	assert.equal(findField(body.view.fields, ["nested", "clientSecret"]).readable, false);
	assert.equal(findField(body.view.fields, ["nested", "clientSecret"]).readOnlyReason, "policy-denied");
	assert.equal(findField(body.view.fields, ["nested", "apiKey"]).role, "secret");
	assert.equal(findField(body.view.fields, ["nested", "apiKey"]).configured, true);
	const raw = JSON.stringify(body);
	for (const leaked of ["PARENT-SENTINEL-CLIENT-LEAK", "PARENT-SENTINEL-SECRET-LEAK"]) {
		assert.equal(raw.includes(leaked), false, `不得经父对象旁路泄漏 ${leaked}`);
	}
	assert.equal(body.view.complete, false);
});

test("标题/描述/枚举标签/根标题统一清洗：不借元数据带出秘密、URL、路径或引用名", () => {
	const schema = envelope({
		1: { type: "string", meta: {
			title: "sk-TITLE-META-LEAK",
			description: "见 https://DESC-URL-LEAK.example/x 与 DEEPSEEK_API_KEY",
		} },
		2: { type: "string", meta: {} },
		3: { type: "const", meta: { description: "ENUM_LABEL_LEAK" }, value: "low" },
		4: { type: "const", meta: { title: "高" }, value: "high" },
		5: { type: "union", meta: {}, list: [3, 4] },
		6: { type: "string", meta: { description: "相对路径 config/SECRET_PATH_LEAK" } },
		7: { type: "object", meta: { title: "Root DEEPSEEK_API_KEY https://ROOT-TITLE-LEAK.example/x" }, dict: { model: 1, other: 2, level: 5, note: 6 } },
	}, 7);
	const r = reader();
	const { body } = r.describe(makeSettings([row({
		ns: "third-party-meta",
		schema,
		value: { model: "m", other: "o", level: "low", note: "n" },
	})]), { ns: "third-party-meta" });
	assert.equal(body.view.title, "third-party-meta", "根标题清洗失败时回落 ns，不带出秘密/URL");
	const model = findField(body.view.fields, ["model"]);
	assert.equal(model.title, "model", "字段标题清洗失败时回落键名");
	assert.equal(model.description, "");
	const level = findField(body.view.fields, ["level"]);
	assert.equal(level.kind, "enum");
	assert.deepEqual(level.options.map((option) => option.label), ["low", "高"]);
	const note = findField(body.view.fields, ["note"]);
	assert.equal(note.description, "");
	const raw = JSON.stringify(body);
	for (const leaked of ["sk-TITLE-META-LEAK", "DESC-URL-LEAK", "DEEPSEEK_API_KEY", "ENUM_LABEL_LEAK", "SECRET_PATH_LEAK", "ROOT-TITLE-LEAK"]) {
		assert.equal(raw.includes(leaked), false, `元数据不得泄漏 ${leaked}`);
	}
});

test("值擦除：绝对路径/URL/连接串/凭据长串逐字段降级，只还原因码且不泄漏原文；同级正常字段仍可读", () => {
	const schema = envelope({
		1: { type: "object", meta: {}, dict: {
			value: 2, text: 2, model: 2, timeout: 2, interval: 2, count: 2, normal: 2, number: 3, flag: 4, empty: 2,
		} },
		2: { type: "string", meta: {} },
		3: { type: "number", meta: {} },
		4: { type: "boolean", meta: {} },
	}, 1);
	const cases = [
		["value", "/home/mark/.dsh/auth-token"],
		["text", "https://user:pass@nas.local/api"],
		["model", "Server=db;User=sa;Password=hunter2"],
		["timeout", "sk-live-super-secret-123456"],
		["interval", "../relative/REL-PATH-VALUE-LEAK.txt"],
		["count", "host.example:3080"],
	];
	const r = reader();
	const value = { value: "LEAK", text: "LEAK", model: "LEAK", timeout: "LEAK", interval: "LEAK", count: "LEAK", normal: "ok", number: 0, flag: false, empty: "" };
	for (const [key, bad] of cases) value[key] = bad;
	const { body } = r.describe(makeSettings([row({ ns: "third-party-values", schema, value })]), { ns: "third-party-values" });
	for (const [key] of cases) {
		const field = body.view.fields.find((f) => f.path.join(".") === key);
		assert.equal(field.readable, false, `${key} 应无值`);
		assert.equal(field.readOnlyReason, "value-redacted");
		assert.equal(field.value, undefined);
		assert.equal(field.defaultValue, undefined);
		assert.equal(field.inheritedValue, undefined);
	}
	assert.equal(body.view.fields.find((f) => f.path.join(".") === "normal").value, "ok");
	assert.equal(body.view.fields.find((f) => f.path.join(".") === "number").value, 0);
	assert.equal(body.view.fields.find((f) => f.path.join(".") === "flag").value, false);
	assert.equal(body.view.fields.find((f) => f.path.join(".") === "empty").value, "");
	const raw = JSON.stringify(body);
	for (const [key, bad] of cases) {
		assert.equal(raw.includes(bad), false, `不得回显 ${key} 原值`);
	}
	assert.equal(raw.includes("hunter2"), false);
	assert.equal(raw.includes("REL-PATH-VALUE-LEAK"), false);
	assert.equal(raw.includes("host.example"), false);
});

test("默认值旁路：schema 默认值为路径/URL/凭据时不出现在 defaultValue；actual 值安全时仅省略默认层", () => {
	const schema = envelope({
		1: { type: "object", meta: {}, dict: { value: 2, model: 3 } },
		2: { type: "string", meta: { default: "https://user:pass@DEFAULT-URL-LEAK" } },
		3: { type: "string", meta: { default: "/home/mark/.ssh/DEFAULT-PATH-LEAK" } },
	}, 1);
	const r = reader();
	const { body } = r.describe(makeSettings([row({
		ns: "third-party-default",
		schema,
		value: { value: "user-value", model: "/home/mark/actual-LEAK" },
		base: { value: "https://base-LEAK" },
		user: { value: "user-value" },
	})]), { ns: "third-party-default" });
	const safe = body.view.fields.find((f) => f.path.join(".") === "value");
	const dangerous = body.view.fields.find((f) => f.path.join(".") === "model");
	assert.equal(safe.value, "user-value");
	assert.equal(safe.defaultValue, undefined);
	assert.equal(safe.inheritedValue, undefined);
	assert.equal(dangerous.value, undefined);
	assert.equal(dangerous.readable, false);
	assert.equal(body.view.complete, false, "默认值/继承值清洗失败也属于不完整，不得 complete:true");
	const raw = JSON.stringify(body);
	for (const leaked of ["DEFAULT-URL-LEAK", "DEFAULT-PATH-LEAK", "base-LEAK", "actual-LEAK"]) {
		assert.equal(raw.includes(leaked), false);
	}
});

test("自由 dict/动态键默认策略拒绝：普通账号名/PRIVATE_VAR 与值均不外泄，键匿名且不展开", () => {
	const schema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "dict", meta: {}, inner: 1 },
		3: { type: "object", meta: {}, dict: { values: 2 } },
	}, 3);
	const r = reader();
	const { body } = r.describe(makeSettings([row({
		ns: "third-party-dict",
		schema,
		value: { values: { "user@example.com": "safe-val", "deadbeefdeadbeefdeadbeefdeadbeef": "safe-val2", alice: "ALICE-LEAK", PRIVATE_VAR: "PRIVATE-VAR-LEAK", routeA: "ok" } },
	})]), { ns: "third-party-dict" });
	const values = body.view.fields.find((f) => f.path.join(".") === "values");
	assert.equal(values.kind, "dict");
	assert.equal(values.readable, false);
	assert.equal(values.readOnlyReason, "policy-denied");
	assert.equal(values.children, undefined);
	assert.equal(values.item, undefined);
	assert.equal(values.value, undefined);
	assert.equal(body.view.complete, false);
	const raw = JSON.stringify(body);
	assert.equal(raw.includes("user@example.com"), false, "动态账号/邮箱键匿名");
	assert.equal(raw.includes("deadbeefdeadbeefdeadbeefdeadbeef"), false, "长令牌键匿名");
	assert.equal(raw.includes("alice"), false, "普通账号名同样不输出");
	assert.equal(raw.includes("routeA"), false);
	assert.equal(raw.includes("PRIVATE_VAR"), false);
	assert.equal(raw.includes("PRIVATE-VAR-LEAK"), false);
	assert.equal(raw.includes("ALICE-LEAK"), false);
	assert.equal(raw.includes("safe-val"), false);
});

test("文本卫生：标题/描述去控制字符与标签、截断；描述/标题不透传脚本", () => {
	const schema = envelope({
		1: { type: "string", meta: { title: "标题\u0000<script>alert(1)</script>", description: "说明\u0007" + "x".repeat(700) } },
		2: { type: "object", meta: {}, dict: { name: 1 } },
	}, 2);
	const r = reader();
	const { body } = r.describe(makeSettings([row({ ns: "third-party-text", schema, value: { name: "v" } })]), { ns: "third-party-text" });
	const field = body.view.fields[0];
	assert.equal(field.title.includes("<script>"), false);
	assert.equal(field.title.includes("\u0000"), false);
	assert.equal(field.description.includes("\u0007"), false);
	assert.ok(field.description.length <= 500);
});

test("集合超限：>50 项的 dict/array 标记 limit-exceeded 不下发子项；未知 union 只读占位", () => {
	const schema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "dict", meta: {}, inner: 1 },
		3: { type: "array", meta: {}, inner: 1 },
		4: { type: "union", meta: {}, list: [1, 2] },
		5: { type: "object", meta: {}, dict: { mapping: 2, items: 3, value: 4 } },
	}, 5);
	const big = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, `v${i}`]));
	const r = reader();
	const { body } = r.describe(makeSettings([row({
		ns: "third-party-limit", schema,
		value: { mapping: big, items: Array.from({ length: 51 }, (_, i) => `v${i}`), value: "x" },
	})]), { ns: "third-party-limit" });
	const bigDict = body.view.fields.find((f) => f.path.join(".") === "mapping");
	assert.equal(bigDict.readable, false);
	assert.equal(bigDict.readOnlyReason, "policy-denied");
	assert.equal(bigDict.children, undefined);
	const bigArray = body.view.fields.find((f) => f.path.join(".") === "items");
	assert.equal(bigArray.readable, false);
	assert.equal(bigArray.readOnlyReason, "limit-exceeded");
	assert.equal(bigArray.children, undefined);
	assert.equal(bigArray.value, undefined);
	const mixed = body.view.fields.find((f) => f.path.join(".") === "value");
	assert.equal(mixed.kind, "unsupported");
	assert.equal(mixed.readable, false);
	assert.equal(mixed.readOnlyReason, "unsupported-shape");
	assert.equal(JSON.stringify(body).includes("k50"), false);
});

test("未标 role 的敏感键按显式策略表 fail-closed（不是 risk 元数据放行）；未知第三方默认 sensitive/strong", () => {
	const r = reader();
	const { body } = r.describe(makeSettings([row({
		ns: "third-party-policy",
		schema: envelope({
			1: { type: "object", meta: {}, dict: { baseURL: 2, model: 2 } },
			2: { type: "string", meta: {} },
		}, 1),
		value: { baseURL: "router.example", model: "m" },
	})]), { ns: "third-party-policy" });
	const baseURL = body.view.fields.find((f) => f.path.join(".") === "baseURL");
	const model = body.view.fields.find((f) => f.path.join(".") === "model");
	assert.equal(baseURL.readable, false);
	assert.equal(baseURL.readOnlyReason, "policy-denied");
	assert.equal(baseURL.risk, "blocked");
	assert.ok(baseURL.riskReasons.includes("sensitivePolicy"));
	assert.equal(baseURL.value, undefined);
	assert.equal(model.risk, "sensitive");
	assert.equal(model.requiresConfirmation, "strong");
	assert.equal(model.writable, false);
	assert.deepEqual(model.allowedOps, []);
});

// ── 5. HTTP 路由：鉴权/方法/HEAD/no-store/降级/旧端点兼容 ──────────────────

let apply;
let testHome;
test.before(async () => {
	testHome = await mkdtemp(join(tmpdir(), "dsh-mobile-settings-v2-"));
	process.env.HOME = testHome;
	({ apply } = await import("../lib/index.js"));
});
test.after(async () => { await rm(testHome, { recursive: true, force: true }); });

const CONFIG = {
	path: "/m", authToken: "1234567890123456", cookieName: "dsh_mobile_token", trustedHosts: [],
	sessionTtlMs: 60_000, rechargeUrl: "https://example.test/top-up", maxConnections: 4,
	warmUpOnStart: false, pushUrls: [], pushCooldownMs: 1, doneGraceMs: 1, pushContent: "minimal",
	rateLimit: {}, lanBridge: { enabled: false, port: 3080, host: "127.0.0.1" }, approvalMode: "mobile",
};

class FakeResponse extends EventEmitter {
	constructor() { super(); this.headersSent = false; this.chunks = []; }
	writeHead(statusCode, headers = {}) { this.statusCode = statusCode; this.headers = headers; this.headersSent = true; }
	write(chunk) { this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)); return true; }
	end(chunk = "") { if (chunk !== "") this.chunks.push(String(chunk)); this.writableEnded = true; this.emit("finish"); }
	destroy() { this.destroyed = true; this.emit("close"); }
}
class FakeRequest extends EventEmitter {
	constructor(url, method = "GET", headers = {}) {
		super(); this.url = url; this.method = method;
		this.headers = { host: "127.0.0.1", "x-mobile-token": CONFIG.authToken, ...headers };
		this.socket = { remoteAddress: "127.0.0.1" }; this.complete = true; this.readable = true; this.destroyed = false;
	}
	on() { return this; } pause() {}
}

function createHarness({ rows = [], settings, llm } = {}) {
	const routes = [];
	const provided = new Map();
	if (settings !== undefined) provided.set("settings", settings);
	else if (rows !== null) provided.set("settings", makeSettings(rows));
	if (llm !== undefined) provided.set("llm", llm);
	const ctx = {
		webServer: { host: "127.0.0.1", port: 43130, register(spec) { routes.push(spec); return () => {}; } },
		logger: { warn() {}, info() {}, debug() {} },
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on() { return () => {}; },
		effect(callback) { const d = callback?.(); return typeof d === "function" ? d : () => {}; },
		inject() {},
	};
	const dispose = apply(ctx, CONFIG, {});
	return { route: routes.find((r) => r.path === "/m/api").handler, clean() { dispose?.(); } };
}

async function call(route, url = "/m/api/host-settings/v2/capabilities", method = "GET", headers = {}) {
	const req = new FakeRequest(url, method, headers);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	await finished;
	const raw = res.chunks.join("");
	let body;
	try { body = JSON.parse(raw); } catch { body = raw; }
	return { status: res.statusCode, headers: res.headers ?? {}, body, raw };
}

const thirdPartyRow = () => row({
	ns: "aten-notes",
	autoGenerate: false,
	schema: envelope({
		1: { type: "string", meta: {} },
		2: { type: "string", meta: { role: "secret" } },
		3: { type: "object", meta: {}, dict: { title: 1, apiKey: 2 } },
	}, 3),
	value: { title: "third-party-title", apiKey: "sk-ROUTE-SECRET-LEAK" },
	secrets: [{ path: ["apiKey"], set: true }],
});

test("路由：能力握手 200 + no-store；显式 x-mobile-token 必须存在（Cookie-only 401）", async () => {
	const h = createHarness({ rows: [thirdPartyRow()] });
	try {
		const ok = await call(h.route);
		assert.equal(ok.status, 200);
		assert.equal(ok.headers["cache-control"], "no-store");
		assert.equal(ok.body.contractVersion, 2);
		assert.equal(ok.body.features.dynamicRead, true);
		const cookieOnly = await call(h.route, "/m/api/host-settings/v2/capabilities", "GET", { "x-mobile-token": "", cookie: `dsh_mobile_token=${CONFIG.authToken}` });
		assert.equal(cookieOnly.status, 401);
		assert.equal(cookieOnly.body.error, "auth-required");
		assert.equal(cookieOnly.body.contractVersion, 2);
		const badHeader = await call(h.route, "/m/api/host-settings/v2/capabilities", "GET", { "x-mobile-token": "wrong" });
		assert.equal(badHeader.status, 401);
	} finally { h.clean(); }
});

test("路由：GET 发现第三方命名空间与详情；值/密钥不泄漏；HEAD 空 body；POST 405；未知 ns 404", async () => {
	const h = createHarness({ rows: [thirdPartyRow()] });
	try {
		const list = await call(h.route, "/m/api/host-settings/v2/namespaces?limit=50");
		assert.equal(list.status, 200);
		assert.equal(list.body.items[0].ns, "aten-notes");
		assert.equal(list.body.items[0].autoGenerate, false);
		assert.equal(list.body.items[0].desktopUi, "unknown");
		const desc = await call(h.route, "/m/api/host-settings/v2/describe?ns=aten-notes");
		assert.equal(desc.status, 200);
		assert.equal(desc.body.view.complete, true);
		const titleField = findField(desc.body.view.fields, ["title"]);
		assert.equal(titleField.value, "third-party-title");
		const secret = findField(desc.body.view.fields, ["apiKey"]);
		assert.equal(secret.configured, true);
		assert.equal(JSON.stringify(desc.body).includes("ROUTE-SECRET-LEAK"), false, "secret 值不得进入任何响应字段");
		const head = await call(h.route, "/m/api/host-settings/v2/describe?ns=aten-notes", "HEAD");
		assert.equal(head.status, 200);
		assert.equal(head.raw, "");
		assert.equal(head.headers["cache-control"], "no-store");
		for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
			const res = await call(h.route, "/m/api/host-settings/v2/namespaces", method);
			assert.equal(res.status, 405, method);
			assert.equal(res.body.error, "method-not-allowed");
			assert.equal(res.body.contractVersion, 2);
			assert.equal(res.headers["cache-control"], "no-store");
		}
		const missing = await call(h.route, "/m/api/host-settings/v2/describe");
		assert.equal(missing.status, 400);
		const gone = await call(h.route, "/m/api/host-settings/v2/describe?ns=no-such");
		assert.equal(gone.status, 404);
		assert.equal(gone.body.error, "namespace-gone");
		const badLimit = await call(h.route, "/m/api/host-settings/v2/namespaces?limit=0");
		assert.equal(badLimit.status, 400);
		assert.equal(badLimit.body.error, "invalid-limit");
	} finally { h.clean(); }
});

test("路由：动态 llm 专用命名空间生效（listConfigurableProviders.settingsNs → editor dedicated）", async () => {
	const llm = { async listConfigurableProviders() { return [{ provider: "custom", settingsNs: "llm-custom" }]; } };
	const h = createHarness({
		rows: [row({ ns: "llm-custom", schema: envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict: { x: 1 } } }, 2), value: { x: "safe" } })],
		llm,
	});
	try {
		const list = await call(h.route, "/m/api/host-settings/v2/namespaces");
		assert.equal(list.status, 200);
		assert.equal(list.body.items[0].editor, "dedicated");
		assert.equal(list.body.items[0].readOnlyReason, "dedicated-page");
		const desc = await call(h.route, "/m/api/host-settings/v2/describe?ns=llm-custom");
		assert.equal(desc.body.view.editor, "dedicated");
	} finally { h.clean(); }
});

test("路由：旧宿主无 v2 能力 → capabilities 200 dynamicRead=false；v2 列表 503；旧 /host-settings 仍兼容", async () => {
	// 0.1.x 只有 get(ns)：旧端点返回 supported:false；v2 能力明确 dynamicRead=false。
	const legacySettings = { get: () => ({ model: "x" }) };
	const h = createHarness({ settings: legacySettings });
	try {
		const caps = await call(h.route, "/m/api/host-settings/v2/capabilities");
		assert.equal(caps.status, 200);
		assert.equal(caps.body.features.dynamicRead, false);
		assert.equal(caps.body.reasons.dynamicRead, "settings-describe-unavailable");
		const list = await call(h.route, "/m/api/host-settings/v2/namespaces");
		assert.equal(list.status, 503);
		assert.equal(list.body.error, "capability-unavailable");
		const old = await call(h.route, "/m/api/host-settings");
		assert.equal(old.status, 200);
		assert.equal(old.body.ok, true);
		assert.equal(old.body.supported, false);
		assert.equal(old.body.reason, "settings-describe-unavailable");
	} finally { h.clean(); }
});

test("路由：旧 /host-settings 仍返回白名单投影（固定兼容），且不接受 POST", async () => {
	const h = createHarness({
		rows: [row({
			ns: "web-search-deepseek",
			schema: envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict: { model: 1, baseURL: 1 } } }, 2),
			value: { model: "deepseek-v4-flash", baseURL: "https://secret.invalid" },
		})],
	});
	try {
		const old = await call(h.route, "/m/api/host-settings");
		assert.equal(old.status, 200);
		assert.equal(old.body.supported, true);
		const model = old.body.namespaces.find((n) => n.ns === "web-search-deepseek")?.fields.find((f) => f.keyPath === "model");
		assert.equal(model.valueText, "deepseek-v4-flash");
		assert.equal(JSON.stringify(old.body).includes("secret.invalid"), false);
		const post = await call(h.route, "/m/api/host-settings", "POST");
		assert.equal(post.status, 405);
	} finally { h.clean(); }
});

test("C1 builtin 标记：已知内置/专用/桌面或 @deepseek-ai 包名为内置；第三方 schema/autoGenerate:false 为非内置", () => {
	const snapshot = {
		entries: [
			{ options: { id: "third-party-notes", name: "@acme/dsh-notes" } },
			{ options: { id: "custom-notes", name: "notes-plugin" } },
			{ options: { id: "action-cards", name: "@deepseek-ai/dsh-action-cards" } },
			{ options: { id: "llm-pi-ai", name: "@deepseek-ai/dsh-llm-pi-ai" } },
		],
	};
	const settings = makeSettings([
		row({ ns: "third-party-notes" }),
		row({ ns: "custom-notes", autoGenerate: false }),
		row({ ns: "action-cards", autoGenerate: false }),
		row({ ns: "llm-pi-ai" }),
		row({ ns: "plugin-market" }),
	]);
	const listed = reader().namespaces(settings, { writeSnapshot: snapshot });
	assert.equal(listed.status, 200);
	const builtin = Object.fromEntries(listed.body.items.map((item) => [item.ns, item.builtin]));
	assert.equal(builtin["third-party-notes"], false);
	assert.equal(builtin["custom-notes"], false);
	assert.equal(builtin["action-cards"], true, "@deepseek-ai 官方包视为内置");
	assert.equal(builtin["llm-pi-ai"], true);
	assert.equal(builtin["plugin-market"], true);
	const view = reader().describe(settings, { ns: "third-party-notes", writeSnapshot: snapshot });
	assert.equal(view.status, 200);
	assert.equal(view.body.view.builtin, false);
});
