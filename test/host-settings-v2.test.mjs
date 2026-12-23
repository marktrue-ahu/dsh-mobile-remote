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

import { createHostSettingsV2Reader, HOST_SETTINGS_V2_CONTRACT_VERSION } from "../lib/settings/host-settings-v2.js";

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

test("capabilities：动态读可用；写/秘密/凭据/审计能力在 T7 恒 false；limits/epoch/policyVersion 完整", () => {
	const seen = [];
	const body = reader().capabilities(makeSettings([row()], seen));
	assert.equal(body.ok, true);
	assert.equal(body.contractVersion, HOST_SETTINGS_V2_CONTRACT_VERSION);
	assert.equal(body.epoch, "epoch-1");
	assert.equal(body.policyVersion, 1);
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
		title: 1, enabled: 2, count: 3, model: 4, weird: 5, level: 8, tags: 10, labels: 12, entries: 14,
	} },
}, 15);

test("describe：字段类型/约束/enum options/嵌套 object-array-dict；未知形状只读占位（无值）", () => {
	const r = reader();
	const rowData = row({
		ns: "third-party-rich",
		schema: richSchema(),
		value: {
			title: "hello", enabled: true, count: 7, model: "pro", weird: "do-not-show", level: "high",
			tags: ["a", "b"], labels: { routeA: "value-a" }, entries: [{ title: "nested" }],
		},
		base: { title: "old", enabled: false, count: 5, model: "flash", tags: ["a"] },
		user: { title: "hello", count: 7 },
	});
	const { status, body } = r.describe(makeSettings([rowData]), { ns: "third-party-rich" });
	assert.equal(status, 200);
	const view = body.view;
	assert.equal(view.complete, true);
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
	assert.equal(model.source, "default");
	assert.equal(model.hasUserOverride, false);
	const enabled = fields.find((f) => f.path.join(".") === "enabled");
	assert.equal(enabled.value, true);
	assert.equal(enabled.source, "default");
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
	assert.equal(labels.item.kind, "string");
	assert.deepEqual(labels.children.map((c) => [c.path.join("."), c.value]), [["labels.routeA", "value-a"]]);
	const entries = fields.find((f) => f.path.join(".") === "entries");
	assert.equal(entries.kind, "array");
	assert.equal(entries.children[0].kind, "object");
	assert.equal(entries.children[0].children[0].path.join("."), "entries.0.title");
	assert.equal(entries.children[0].children[0].value, "nested");
	const weird = fields.find((f) => f.path.join(".") === "weird");
	assert.equal(weird.kind, "unsupported");
	assert.equal(weird.readable, false);
	assert.equal(weird.readOnlyReason, "unsupported-shape");
	assert.equal(weird.value, undefined);
	const raw = JSON.stringify(body);
	assert.equal(raw.includes("do-not-show"), false, "未知形状字段的值不得下发");
	// 字段 ID：不透明、同快照重读稳定、随 revision 变化
	const again = r.describe(makeSettings([rowData]), { ns: "third-party-rich" }).body.view.fields;
	assert.equal(again.find((f) => f.path.join(".") === "title").fieldId, title.fieldId);
	assert.match(title.fieldId, /^f_[0-9a-f]{24}$/);
	const changed = r.describe(makeSettings([{ ...rowData, revision: 5 }]), { ns: "third-party-rich" }).body.view.fields;
	assert.notEqual(changed.find((f) => f.path.join(".") === "title").fieldId, title.fieldId);
});

test("来源四态：user / inherited / default / unknown；继承层按原值比较（0/false/空串不是缺失）", () => {
	const schema = envelope({
		1: { type: "number", meta: { default: 0 } },
		2: { type: "boolean", meta: { default: false } },
		3: { type: "string", meta: { default: "x" } },
		4: { type: "object", meta: {}, dict: { zero: 1, off: 2, text: 3, missing: 1 } },
	}, 4);
	const r = reader();
	const mk = (rowData) => r.describe(makeSettings([rowData]), { ns: "third-party-zero" }).body.view.fields;
	const withLayers = mk(row({
		ns: "third-party-zero", schema,
		value: { zero: 0, off: false, text: "y" },
		base: { zero: 0, off: false, text: "x" },
		user: { text: "y" },
	}));
	const zero = withLayers.find((f) => f.path.join(".") === "zero");
	const off = withLayers.find((f) => f.path.join(".") === "off");
	const text = withLayers.find((f) => f.path.join(".") === "text");
	const missing = withLayers.find((f) => f.path.join(".") === "missing");
	assert.equal(zero.source, "default", "base=0 与默认 0 相同应判 default");
	assert.equal(off.source, "default");
	assert.equal(text.source, "user");
	assert.equal(text.hasUserOverride, true);
	assert.equal(missing.value, undefined);
	assert.equal(zero.value, 0);
	assert.equal(off.value, false);
	const unknown = mk(row({ ns: "third-party-zero", schema, value: { zero: 1 }, omitLayers: true }));
	const unknownZero = unknown.find((f) => f.path.join(".") === "zero");
	assert.equal(unknownZero.source, "unknown");
	assert.equal(unknownZero.hasUserOverride, null);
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
	assert.equal(ref.configured, false);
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
	assert.equal(headers.hidden, true);
	assert.equal(headers.readable, false);
	assert.equal(headers.readOnlyReason, "hidden");
	assert.equal(secretMode.hidden, true);
	assert.equal(secretMode.readOnlyReason, "hidden");
	assert.equal(name.value, "visible");
	const raw = JSON.stringify(body);
	for (const leaked of ["TOKEN-ACCOUNT-LEAK", "TOKEN-TEAM-LEAK", "HEADER-LEAK", "HIDDEN-LEAK"]) {
		assert.equal(raw.includes(leaked), false, `不得泄漏 ${leaked}`);
	}
});

test("值擦除：绝对路径/URL/连接串/凭据长串逐字段降级，只还原因码且不泄漏原文；同级正常字段仍可读", () => {
	const schema = envelope({
		1: { type: "object", meta: {}, dict: {
			path: 2, url: 2, dsn: 2, tokenish: 2, normal: 2, number: 3, flag: 4, empty: 2,
		} },
		2: { type: "string", meta: {} },
		3: { type: "number", meta: {} },
		4: { type: "boolean", meta: {} },
	}, 1);
	const cases = [
		["path", "/home/mark/.dsh/auth-token"],
		["url", "https://user:pass@nas.local/api"],
		["dsn", "Server=db;User=sa;Password=hunter2"],
		["tokenish", "sk-live-super-secret-123456"],
	];
	const r = reader();
	const value = { path: "SAFE-PATH-LEAK", url: "https://LEAK", dsn: "LEAK", tokenish: "LEAK", normal: "ok", number: 0, flag: false, empty: "" };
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
});

test("默认值旁路：schema 默认值为路径/URL/凭据时不出现在 defaultValue；actual 值安全时仅省略默认层", () => {
	const schema = envelope({
		1: { type: "object", meta: {}, dict: { safe: 2, dangerous: 3 } },
		2: { type: "string", meta: { default: "https://user:pass@DEFAULT-URL-LEAK" } },
		3: { type: "string", meta: { default: "/home/mark/.ssh/DEFAULT-PATH-LEAK" } },
	}, 1);
	const r = reader();
	const { body } = r.describe(makeSettings([row({
		ns: "third-party-default",
		schema,
		value: { safe: "user-value", dangerous: "/home/mark/actual-LEAK" },
		base: { safe: "https://base-LEAK" },
		user: { safe: "user-value" },
	})]), { ns: "third-party-default" });
	const safe = body.view.fields.find((f) => f.name === "safe" || f.path.join(".") === "safe");
	const dangerous = body.view.fields.find((f) => f.path.join(".") === "dangerous");
	assert.equal(safe.value, "user-value");
	assert.equal(safe.defaultValue, undefined);
	assert.equal(safe.inheritedValue, undefined);
	assert.equal(dangerous.value, undefined);
	assert.equal(dangerous.readable, false);
	const raw = JSON.stringify(body);
	for (const leaked of ["DEFAULT-URL-LEAK", "DEFAULT-PATH-LEAK", "base-LEAK", "actual-LEAK"]) {
		assert.equal(raw.includes(leaked), false);
	}
});

test("动态 dict 键：敏感键名/账号标识匿名成 *，原始键不进入响应；安全键保留", () => {
	const schema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "dict", meta: {}, inner: 1 },
		3: { type: "object", meta: {}, dict: { values: 2 } },
	}, 3);
	const r = reader();
	const { body } = r.describe(makeSettings([row({
		ns: "third-party-dict",
		schema,
		value: { values: { "user@example.com": "safe-val", "deadbeefdeadbeefdeadbeefdeadbeef": "safe-val2", routeA: "ok" } },
	})]), { ns: "third-party-dict" });
	const values = body.view.fields.find((f) => f.path.join(".") === "values");
	const paths = values.children.map((c) => c.path.join("."));
	assert.ok(paths.includes("values.routeA"));
	assert.ok(paths.includes("values.*"));
	const raw = JSON.stringify(body);
	assert.equal(raw.includes("user@example.com"), false, "动态账号/邮箱键匿名");
	assert.equal(raw.includes("deadbeefdeadbeefdeadbeefdeadbeef"), false, "长令牌键匿名");
});

test("文本卫生：标题/描述去控制字符与标签、截断；描述/标题不透传脚本", () => {
	const schema = envelope({
		1: { type: "string", meta: { title: "标题\u0000<script>alert(1)</script>", description: "说明\u0007" + "x".repeat(700) } },
		2: { type: "object", meta: {}, dict: { field: 1 } },
	}, 2);
	const r = reader();
	const { body } = r.describe(makeSettings([row({ ns: "third-party-text", schema, value: { field: "v" } })]), { ns: "third-party-text" });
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
		5: { type: "object", meta: {}, dict: { bigDict: 2, bigArray: 3, mixed: 4 } },
	}, 5);
	const big = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, `v${i}`]));
	const r = reader();
	const { body } = r.describe(makeSettings([row({
		ns: "third-party-limit", schema,
		value: { bigDict: big, bigArray: Array.from({ length: 51 }, (_, i) => `v${i}`), mixed: "x" },
	})]), { ns: "third-party-limit" });
	for (const key of ["bigDict", "bigArray"]) {
		const field = body.view.fields.find((f) => f.path.join(".") === key);
		assert.equal(field.readable, false);
		assert.equal(field.readOnlyReason, "limit-exceeded");
		assert.equal(field.children, undefined);
		assert.equal(field.value, undefined);
	}
	const mixed = body.view.fields.find((f) => f.path.join(".") === "mixed");
	assert.equal(mixed.kind, "unsupported");
	assert.equal(mixed.readable, false);
	assert.equal(mixed.readOnlyReason, "unsupported-shape");
	assert.equal(JSON.stringify(body).includes("k50"), false);
});

test("路径/URL 策略：baseURL 等敏感名在策略元数据中标记 sensitive；未知第三方默认 sensitive/strong", () => {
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
	assert.equal(baseURL.risk, "sensitive");
	assert.ok(baseURL.riskReasons.includes("thirdPartyUnclassified"));
	assert.ok(baseURL.riskReasons.includes("sensitiveField"));
	assert.equal(baseURL.requiresConfirmation, "strong");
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
