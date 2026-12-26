// GitLab #263 A1：DSH 设置中心宿主只读投影（账户/通用/远程/官方插件卡片/Agent 预设）。
// 约束：只读 GET/HEAD；显式 token；限流/no-store；绝不透出 token/登录链接/密钥/ref/环境变量名/任意字段树。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let apply;
let testHome;

test.before(async () => {
  testHome = await mkdtemp(join(tmpdir(), "dsh-mobile-settings-center-"));
  process.env.HOME = testHome;
  ({ apply } = await import("../lib/index.js"));
});
test.after(async () => { await rm(testHome, { recursive: true, force: true }); });

const TOKEN = "1234567890123456";
const CONFIG = {
  path: "/m", authToken: TOKEN, cookieName: "dsh_mobile_token", trustedHosts: [],
  sessionTtlMs: 60_000, rechargeUrl: "https://example.test/top-up", maxConnections: 4,
  warmUpOnStart: false, pushUrls: [], pushCooldownMs: 1, doneGraceMs: 1, pushContent: "minimal",
  rateLimit: {}, lanBridge: { enabled: false, port: 3080, host: "127.0.0.1" }, approvalMode: "mobile",
};

class FakeResponse extends EventEmitter {
  constructor() { super(); this.headersSent = false; this.chunks = []; }
  writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; this.headersSent = true; }
  write(chunk) { this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)); return true; }
  end(chunk = "") { if (chunk !== "") this.chunks.push(String(chunk)); this.writableEnded = true; this.emit("finish"); }
  destroy() { this.destroyed = true; this.emit("close"); }
}
class FakeRequest extends EventEmitter {
  constructor(url, method = "GET", { token = TOKEN } = {}) {
    super(); this.url = url; this.method = method;
    this.headers = {
      host: "127.0.0.1",
      ...(token === null ? {} : { "x-mobile-token": token }),
      "content-type": "application/json",
    };
    this.socket = { remoteAddress: "127.0.0.1" }; this.complete = true; this.readable = true; this.destroyed = false;
  }
  on(event, handler) {
    if (event === "end") setImmediate(() => handler());
    return this;
  }
  pause() {}
}

function createHarness(providedValues = {}) {
  const routes = [];
  const provided = new Map([["sessions", { get: () => undefined, list: () => [] }]]);
  for (const [key, value] of Object.entries(providedValues)) provided.set(key, value);
  const ctx = {
    webServer: { host: "127.0.0.1", port: 43180, register(spec) { routes.push(spec); return () => {}; } },
    logger: { warn() {}, info() {} },
    get(name) { return provided.get(name); },
    provide(name, value) { provided.set(name, value); },
    on() { return () => {}; },
    effect(callback) { const d = callback?.(); return typeof d === "function" ? d : () => {}; },
    inject() {},
  };
  const dispose = apply(ctx, CONFIG);
  return { route: routes.find((r) => r.path === "/m/api").handler, clean() { dispose?.(); } };
}

async function call(route, url, { method = "GET", token = TOKEN } = {}) {
  const req = new FakeRequest(url, method, { token });
  const res = new FakeResponse();
  const finished = new Promise((resolve) => res.once("finish", resolve));
  route(req, res);
  await finished;
  const raw = res.chunks.join("");
  let parsed;
  try { parsed = JSON.parse(raw); } catch { parsed = raw; }
  return { status: res.statusCode, body: parsed, raw, headers: res.headers };
}

test("A1 只读端点：未鉴权 401、写方法 405、no-store；全部断言不泄漏敏感字段", async () => {
  const h = createHarness();
  try {
    for (const path of ["account", "remote", "general", "plugin-cards", "agent-presets"]) {
      const unauth = await call(h.route, `/m/api/dsh-settings/${path}`, { token: null });
      assert.equal(unauth.status, 401, path);
      assert.equal(unauth.body.error, "auth-required");
      const write = await call(h.route, `/m/api/dsh-settings/${path}`, { method: "POST" });
      assert.equal(write.status, 405, path);
      const ok = await call(h.route, `/m/api/dsh-settings/${path}`);
      assert.equal(ok.headers?.["cache-control"], "no-store", path);
    }
  } finally { h.clean(); }
});

test("A1 账户：未登录/缺服务/独立失败/owner 403 分开；资料与余额脱敏、不带 token/链接", async () => {
  const signedOut = createHarness({ deepseekAccount: { getState: async () => ({ status: "signed-out", links: { usageUrl: "https://secret.example/u", topUpUrl: "https://secret.example/t" } }) } });
  try {
    const res = await call(signedOut.route, "/m/api/dsh-settings/account");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, available: true, signedIn: false, status: "signed-out" });
    assert.equal(res.raw.includes("secret.example"), false);
  } finally { signedOut.clean(); }

  const missing = createHarness();
  try {
    const res = await call(missing.route, "/m/api/dsh-settings/account");
    assert.equal(res.body.available, false);
    assert.equal(res.body.reason, "account-unavailable");
  } finally { missing.clean(); }

  const calls = { profile: 0, balance: 0, metadata: null };
  const account = {
    getState: async () => ({ status: "credential-stored" }),
    getProfile: async (meta) => {
      calls.profile += 1; calls.metadata = meta;
      return { status: "ready", value: { id: "UID-SECRET", name: "测试用户", contact: "138****0000", avatarUrl: "https://cdn.example/a.png?token=SECRET", token: "TOKEN-SENTINEL" } };
    },
    getBalance: async () => ({ status: "ready", value: [{ currency: "CNY", balance: "12.34" }], bonusWallets: [{ currency: "CNY", balance: "0.50" }, { currency: "USD", balance: "9.99" }] }),
  };
  const h = createHarness({ deepseekAccount: account });
  try {
    const res = await call(h.route, "/m/api/dsh-settings/account?locale=en");
    assert.equal(res.status, 200);
    assert.equal(res.body.signedIn, true);
    assert.equal(res.body.profileStatus, "ready");
    assert.equal(res.body.profile.name, "测试用户");
    assert.equal(res.body.profile.contact, "138****0000");
    assert.equal(res.body.profile.avatarUrl, "https://cdn.example/a.png");
    assert.equal(res.body.balanceStatus, "ready");
    assert.deepEqual(res.body.balance.wallets, [{ currency: "CNY", balance: "12.34" }]);
    assert.equal(res.body.balance.bonusWallets.length, 2);
    assert.equal(calls.metadata.locale, "en");
    for (const leak of ["UID-SECRET", "TOKEN-SENTINEL", "SECRET"]) assert.equal(res.raw.includes(leak), false, `不得泄漏 ${leak}`);
  } finally { h.clean(); }

  const partial = createHarness({
    deepseekAccount: {
      getState: async () => ({ status: "credential-stored" }),
      getProfile: async () => ({ status: "failed" }),
      getBalance: async () => ({ status: "ready", value: [{ currency: "USD", balance: "1.00" }], bonusWallets: [] }),
    },
  });
  try {
    const res = await call(partial.route, "/m/api/dsh-settings/account");
    assert.equal(res.body.profileStatus, "failed");
    assert.equal(res.body.profile, null);
    assert.equal(res.body.balanceStatus, "ready");
    assert.equal(res.body.balance.wallets[0].balance, "1.00");
  } finally { partial.clean(); }

  const forbidden = createHarness({ deepseekAccount: { getState: async () => { const e = new Error("owner only"); e.code = "account/owner-required"; throw e; } } });
  try {
    const res = await call(forbidden.route, "/m/api/dsh-settings/account");
    assert.equal(res.status, 403);
    assert.equal(res.body.error, "account-forbidden");
  } finally { forbidden.clean(); }
});

test("A1 远程：只回公开地址/状态，不带 query/fragment/userinfo/登录链接；不启用/缺能力如实降级", async () => {
  const h = createHarness({
    remoteConnection: {
      status: () => ({
        url: "http://user:pass@192.168.1.20:3080/?token=SECRET#frag",
        availability: "available",
        loginUrlAllowed: true,
        ticket: "TICKET-SECRET",
        loginUrl: "https://login.example/#SECRET",
        pollIntervalMs: 2000,
      }),
    },
  });
  try {
    const res = await call(h.route, "/m/api/dsh-settings/remote");
    assert.equal(res.status, 200);
    assert.equal(res.body.available, true);
    assert.equal(res.body.url, "http://192.168.1.20:3080/");
    assert.equal(res.body.loopbackOnly, false);
    assert.equal(res.body.availability, "available");
    assert.equal(res.body.loginUrlAllowed, true);
    for (const leak of ["SECRET", "user", "pass", "TICKET", "https://login.example", "fragment"]) assert.equal(res.raw.includes(leak), false, `不得泄漏 ${leak}`);
  } finally { h.clean(); }

  const loopback = createHarness({ remoteConnection: { status: () => ({ url: "http://127.0.0.1:3080", availability: "untrusted-host", loginUrlAllowed: false }) } });
  try {
    const res = await call(loopback.route, "/m/api/dsh-settings/remote");
    assert.equal(res.body.url, "http://127.0.0.1:3080/");
    assert.equal(res.body.loopbackOnly, true);
    assert.equal(res.body.availability, "untrusted-host");
    assert.equal(res.body.loginUrlAllowed, false);
  } finally { loopback.clean(); }

  const missing = createHarness();
  try {
    const res = await call(missing.route, "/m/api/dsh-settings/remote");
    assert.equal(res.body.available, false);
    assert.equal(res.body.reason, "remote-connection-unavailable");
  } finally { missing.clean(); }

  const forbidden = createHarness({ remoteConnection: { status: () => { const e = new Error("owner"); e.code = "remote-connection/owner-required"; throw e; } } });
  try {
    const res = await call(forbidden.route, "/m/api/dsh-settings/remote");
    assert.equal(res.status, 403);
    assert.equal(res.body.error, "remote-connection-forbidden");
  } finally { forbidden.clean(); }
});

test("A1 通用设置：手机适用行只读摘要；不暴露 namespace/字段；不可读/缺服务如实 desktop-only", async () => {
  const anchorDir = await mkdtemp(join(tmpdir(), "dsh-mobile-anchor-"));
  const anchor = join(anchorDir, "install.json");
  await writeFile(anchor, JSON.stringify({ version: "0.3.0-rc.4" }));
  try {
    const settingsMap = {
      "ui-settings": { enabled: true, secret: "SHOULD-NOT-LEAK" },
      "session-log-deepseek": { enabled: false, token: "SHOULD-NOT-LEAK" },
    };
    const h = createHarness({
      settings: { get: (ns) => settingsMap[ns] },
      profileContext: { installAnchor: anchor },
      permissionPresets: {
        presets: { "read-only": { name: "Read Only" }, acceptEdits: { name: "Accept Edits" } },
        defaultSettings: () => ({ defaultPreset: "acceptEdits" }),
      },
    });
    try {
      const res = await call(h.route, "/m/api/dsh-settings/general");
      assert.equal(res.status, 200);
      const byId = Object.fromEntries(res.body.rows.map((row) => [row.id, row]));
      assert.equal(byId["default-permission"].value, "Accept Edits");
      assert.equal(byId["default-permission"].status, "available");
      assert.equal(byId["code-work-view"].value, "已开启");
      assert.equal(byId["session-log-upload"].value, "已关闭");
      assert.equal(byId["dsh-version"].value, "0.3.0-rc.4");
      for (const row of res.body.rows) {
        assert.equal(row.readOnly, true);
        assert.equal("namespace" in row, false);
      }
      for (const leak of ["ui-settings", "session-log-deepseek", "SHOULD-NOT-LEAK", "acceptEdits\""]) assert.equal(res.raw.includes(leak), false, `不得泄漏 ${leak}`);
    } finally { h.clean(); }

    const bare = createHarness({ settings: { get: () => undefined } });
    try {
      const res = await call(bare.route, "/m/api/dsh-settings/general");
      const byId = Object.fromEntries(res.body.rows.map((row) => [row.id, row]));
      assert.equal(byId["code-work-view"].status, "desktop-only");
      assert.equal(byId["code-work-view"].value, null);
      assert.equal(byId["session-log-upload"].status, "desktop-only");
      assert.equal(byId["default-permission"].status, "desktop-only");
      assert.equal(byId["dsh-version"].status, "unavailable");
    } finally { bare.clean(); }
  } finally { await rm(anchorDir, { recursive: true, force: true }); }
});

test("A1 官方插件卡片：只读摘要/密钥仅状态、顺序固定；无 settings 时 desktop_only；不泄漏 ref/值", async () => {
  const describeCalls = [];
  const settingsMap = {
    "bash-sandbox": { enabled: true },
    "web-search-deepseek": { enabled: true },
    "web-deepseek-api": { searchApiKeyEnv: "SEARCH_REF_SECRET", fetchApiKeyEnv: "FETCH_REF_SECRET", model: "m" },
    "agent-loop": { maxSteps: 10 },
    "session-log-deepseek": { enabled: true },
  };
  const h = createHarness({
    settings: { get: (ns) => settingsMap[ns] },
    credentials: {
      describe: async (ref) => {
        describeCalls.push(ref);
        return { configured: ref === "SEARCH_REF_SECRET", masked: "MASK-SECRET", source: "env" };
      },
    },
  });
  try {
    const res = await call(h.route, "/m/api/dsh-settings/plugin-cards");
    assert.equal(res.status, 200);
    assert.equal(res.body.available, true);
    assert.deepEqual(res.body.cards.map((c) => c.id), ["subagent", "web-search", "agent-loop", "shell", "session-log", "action-cards"]);
    const byId = Object.fromEntries(res.body.cards.map((c) => [c.id, c]));
    assert.equal(byId["web-search"].state, "configured");
    assert.equal(byId["web-search"].keyStatus, "configured");
    assert.equal(byId["shell"].state, "read_only");
    assert.equal(byId["shell"].readOnly, true);
    assert.equal(byId["subagent"].state, "desktop_only");
    assert.equal(byId["session-log"].state, "read_only");
    assert.equal(describeCalls.length, 2);
    for (const leak of ["SEARCH_REF_SECRET", "FETCH_REF_SECRET", "MASK-SECRET", "bash-sandbox", "web-deepseek-api", "settings"]) assert.equal(res.raw.includes(leak), false, `不得泄漏 ${leak}`);
  } finally { h.clean(); }

  const noSettings = createHarness();
  try {
    const res = await call(noSettings.route, "/m/api/dsh-settings/plugin-cards");
    assert.equal(res.body.available, false);
    assert.ok(res.body.cards.every((c) => c.state === "desktop_only"));
  } finally { noSettings.clean(); }

  const credFail = createHarness({
    settings: { get: (ns) => (ns === "web-deepseek-api" ? { searchApiKeyEnv: "REF-1" } : undefined) },
    credentials: { describe: async () => { throw new Error("boom"); } },
  });
  try {
    const res = await call(credFail.route, "/m/api/dsh-settings/plugin-cards");
    const card = res.body.cards.find((c) => c.id === "web-search");
    assert.equal(card.keyStatus, "unknown");
    assert.equal(card.state, "unknown");
  } finally { credFail.clean(); }

  const unconfigured = createHarness({
    settings: { get: (ns) => (ns === "web-deepseek-api" ? { searchApiKeyEnv: "REF_2", fetchApiKeyEnv: "REF_3" } : ns === "web-search-deepseek" ? {} : undefined) },
    credentials: { describe: async () => ({ configured: false }) },
  });
  try {
    const res = await call(unconfigured.route, "/m/api/dsh-settings/plugin-cards");
    const card = res.body.cards.find((c) => c.id === "web-search");
    assert.equal(card.keyStatus, "unconfigured");
    assert.equal(card.state, "unconfigured", "unconfigured 不得显示为使用默认/只读");
    assert.equal(JSON.stringify(res.body).includes("使用默认"), false);
  } finally { unconfigured.clean(); }
});

test("A1 Agent 预设：roster/默认/builtin/broken 布尔、只读安全组合摘要；not-found/非法 id/缺能力降级", async () => {
  const listenerSentinels = [
    "SECRET_TOKEN_SENTINEL",
    "/home/mark/secret/path",
    "https://internal.example/?token=SENTINEL",
  ];
  const presetService = {
    defaultId: "standard",
    remoteExportList: async () => ({ presets: [
      { id: "standard", name: "标准模式", description: "默认预设", isDefault: true },
      { id: "custom-review", name: "自定义审查", description: "审查", isDefault: false },
      { id: "broken-one", name: "损坏预设", isDefault: false, broken: "Error: /home/secret/path/boom" },
    ] }),
    compositionInventory: async () => [
      {
        id: "standard", name: "标准模式", isDefault: true,
        rows: [
          { entryId: "safe-entry", moduleName: "@deepseek-ai/dsh-agent-loop", enabled: true, fiberState: 2, condition: "process.env.SECRET_TOKEN_SENTINEL", rawYaml: "apiKey: SECRET_TOKEN_SENTINEL" },
          { entryId: "file-entry", moduleName: "file:/home/mark/secret/path?token=SECRET_TOKEN_SENTINEL", enabled: "conditional", condition: "https://internal.example/?token=SENTINEL" },
          { entryId: "num-zero", moduleName: "@deepseek-ai/dsh-shell", enabled: false, fiberState: 0 },
          { entryId: "num-five", moduleName: "@deepseek-ai/dsh-session-log", enabled: true, fiberState: 5 },
          { entryId: "num-bad", moduleName: "@deepseek-ai/dsh-unknown", enabled: true, fiberState: 99 },
        ],
      },
      { id: "broken-one", name: "损坏预设", isDefault: false, broken: "/home/secret/path/boom", rows: [] },
    ],
  };
  const h = createHarness({ agentPresets: presetService });
  try {
    const list = await call(h.route, "/m/api/dsh-settings/agent-presets");
    assert.equal(list.status, 200);
    assert.equal(list.body.available, true);
    assert.equal(list.body.defaultId, "standard");
    assert.equal(list.body.canRead, true);
    assert.equal(list.body.truncated, false);
    const byId = Object.fromEntries(list.body.presets.map((p) => [p.id, p]));
    assert.equal(byId.standard.builtin, true);
    assert.equal(byId.standard.isDefault, true);
    assert.equal(byId["custom-review"].builtin, false);
    assert.equal(byId["broken-one"].broken, true);
    assert.equal("brokenMessage" in byId["broken-one"], false);
    assert.equal(list.raw.includes("/home/secret/path"), false, "不泄漏 broken 诊断原文");

    const comp = await call(h.route, "/m/api/dsh-settings/agent-presets?id=standard");
    assert.equal(comp.status, 200);
    assert.equal(comp.body.compositionAvailable, true);
    assert.equal(comp.body.copyAllowed, true);
    assert.equal(comp.body.truncated, false);
    assert.equal(comp.body.content.includes("preset: standard"), true);
    assert.equal(comp.body.content.includes("module: @deepseek-ai/dsh-agent-loop"), true);
    assert.equal(comp.body.content.includes("enabled: conditional"), true);
    assert.equal(comp.body.content.includes("state: active"), true, "数值 FiberState 2 映射 active");
    assert.equal(comp.body.content.includes("state: pending"), true, "数值 FiberState 0 映射 pending");
    assert.equal(comp.body.content.includes("state: unloading"), true, "数值 FiberState 5 映射 unloading");
    assert.equal(comp.body.content.includes("state: 99"), false, "非白名单 FiberState 不得输出任意值");
    assert.equal(comp.body.content.includes("state: unknown"), false);
    assert.equal(comp.body.content.includes("SECRET_TOKEN_SENTINEL"), false, "绝不复制原始 YAML/condition/配置值");
    assert.equal(comp.body.content.includes("/home/mark/secret/path"), false, "非法模块路径必须隐藏");
    assert.equal(comp.body.content.includes("internal.example"), false, "内部地址必须隐藏");
    assert.equal(comp.body.redactedRows >= 1, true);
    assert.equal("rawYaml" in comp.body, false);
    assert.equal("condition" in comp.body, false);

    const broken = await call(h.route, "/m/api/dsh-settings/agent-presets?id=broken-one");
    assert.equal(broken.status, 200);
    assert.equal(broken.body.compositionAvailable, false);
    assert.equal(broken.body.reason, "composition-broken");
    assert.equal(broken.body.broken, true);
    assert.equal(broken.body.copyAllowed, false);
    assert.equal("content" in broken.body, false);
    assert.equal(broken.raw.includes("/home/secret/path"), false);

    const missing = await call(h.route, "/m/api/dsh-settings/agent-presets?id=missing");
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, "agent-preset-not-found");
    const bad = await call(h.route, "/m/api/dsh-settings/agent-presets?id=../evil");
    assert.equal(bad.status, 400);
  } finally { h.clean(); }

  // compositionInventory 不可用：不返回内容、不可复制；不 fallback 到原始 readDocument YAML。
  const noInventory = createHarness({ agentPresets: {
    list: async () => [{ id: "standard", name: "标准", isDefault: true }],
    defaultId: "standard",
    readDocument: async () => ({ agentPreset: "standard", content: "apiKey: SECRET_YAML_SENTINEL" }),
  } });
  try {
    const list = await call(noInventory.route, "/m/api/dsh-settings/agent-presets");
    assert.equal(list.body.available, true);
    assert.equal(list.body.canRead, false);
    const comp = await call(noInventory.route, "/m/api/dsh-settings/agent-presets?id=standard");
    assert.equal(comp.status, 200);
    assert.equal(comp.body.compositionAvailable, false);
    assert.equal(comp.body.reason, "composition-unavailable");
    assert.equal(comp.body.copyAllowed, false);
    assert.equal("content" in comp.body, false);
    assert.equal(comp.raw.includes("SECRET_YAML_SENTINEL"), false);
  } finally { noInventory.clean(); }

  const unavailable = createHarness();
  try {
    const res = await call(unavailable.route, "/m/api/dsh-settings/agent-presets");
    assert.equal(res.body.available, false);
    assert.equal(res.body.reason, "agent-presets-unavailable");
  } finally { unavailable.clean(); }
});

test("A1 Agent 预设 100 条上限保留默认项；<100 时不截断全量返回", async () => {
  const many = Array.from({ length: 1200 }, (_, i) => ({
    id: `preset-${String(i).padStart(4, "0")}`,
    name: `预设 ${i}`,
    isDefault: i === 1100,
  }));
  const h = createHarness({ agentPresets: { defaultId: "preset-1100", remoteExportList: async () => ({ presets: many }) } });
  try {
    const res = await call(h.route, "/m/api/dsh-settings/agent-presets");
    assert.equal(res.status, 200);
    assert.equal(res.body.presets.length, 100);
    assert.equal(res.body.truncated, true);
    assert.equal(res.body.defaultId, "preset-1100");
    const def = res.body.presets.find((p) => p.id === "preset-1100");
    assert.ok(def, "默认项不得被 100 条截断丢掉");
    assert.equal(def.isDefault, true);
  } finally { h.clean(); }

  const few = many.slice(0, 7).map((row, i) => ({ ...row, isDefault: i === 6 }));
  const h2 = createHarness({ agentPresets: { defaultId: "preset-0006", remoteExportList: async () => ({ presets: few }) } });
  try {
    const res = await call(h2.route, "/m/api/dsh-settings/agent-presets");
    assert.equal(res.body.presets.length, 7);
    assert.equal(res.body.truncated, false);
    assert.equal(res.body.defaultId, "preset-0006");
    assert.equal(res.body.presets.find((p) => p.id === "preset-0006").isDefault, true);
  } finally { h2.clean(); }
});

test("A1 Agent 组合摘要：UTF-8 字节截断（非 UTF-16 code unit）并禁用复制", async () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({
    entryId: `${String(i).padStart(3, "0")}-${"id".repeat(39)}`,
    moduleName: `${"a".repeat(120)}`,
    enabled: true,
  }));
  const h = createHarness({ agentPresets: { compositionInventory: async () => [{ id: "big", name: "大预设", rows }] } });
  try {
    const res = await call(h.route, "/m/api/dsh-settings/agent-presets?id=big");
    assert.equal(res.status, 200);
    assert.equal(res.body.compositionAvailable, true);
    assert.equal(res.body.truncated, true);
    assert.equal(res.body.copyAllowed, false);
    assert.ok(Buffer.byteLength(res.body.content, "utf8") <= 32 * 1024, "必须按 UTF-8 字节限制");
    assert.equal(res.body.content.includes("�"), false, "不得截断到半个 UTF-8 字符");
  } finally { h.clean(); }
});

test("A1 只读限流：同来源超过 120 次/分钟返回 429 且带 retry-after", async () => {
  const h = createHarness();
  try {
    let last;
    for (let i = 0; i < 121; i += 1) last = await call(h.route, "/m/api/dsh-settings/plugin-cards");
    assert.equal(last.status, 429);
    assert.equal(last.body.error, "rate-limited");
    assert.equal(last.headers?.["retry-after"], "60");
  } finally { h.clean(); }
});

test("A1 账户：profile/balance 并行读取（不串行）；状态未知/联系信息再脱敏", async () => {
  let profileStarted = false;
  let balanceStarted = false;
  let releaseProfile;
  let releaseBalance;
  const profileDeferred = new Promise((resolve) => { releaseProfile = resolve; });
  const balanceDeferred = new Promise((resolve) => { releaseBalance = resolve; });
  const slow = createHarness({
    deepseekAccount: {
      getState: async () => ({ status: "credential-stored" }),
      getProfile: async () => { profileStarted = true; return profileDeferred; },
      getBalance: async () => { balanceStarted = true; return balanceDeferred; },
    },
  });
  try {
    const pending = call(slow.route, "/m/api/dsh-settings/account");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(profileStarted, true, "profile 必须在等待 balance 前启动");
    assert.equal(balanceStarted, true, "balance 必须与 profile 并行启动，不得串行 30s+30s");
    releaseProfile({ status: "ready", value: { name: "并行用户", contact: "user@example.com" } });
    releaseBalance({ status: "ready", value: [{ currency: "CNY", balance: "2.00" }], bonusWallets: [] });
    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal(res.body.profileStatus, "ready");
    assert.equal(res.body.balanceStatus, "ready");
    assert.equal(res.body.profile.contact, "u***@example.com", "原始邮箱必须脱敏后再返回");
    assert.equal(res.raw.includes("user@example.com"), false);
  } finally { slow.clean(); }

  const rawPhone = createHarness({
    deepseekAccount: {
      getState: async () => ({ status: "credential-stored" }),
      getProfile: async () => ({ status: "ready", value: { name: "电话用户", contact: "13812345678" } }),
      getBalance: async () => ({ status: "failed" }),
    },
  });
  try {
    const res = await call(rawPhone.route, "/m/api/dsh-settings/account");
    assert.equal(res.body.profileStatus, "ready");
    assert.equal(res.body.profile.contact, "138****5678");
    assert.equal(res.raw.includes("13812345678"), false);
    assert.equal(res.body.balanceStatus, "failed");
    assert.equal(res.body.balance, null);
  } finally { rawPhone.clean(); }

  const unknown = createHarness({ deepseekAccount: { getState: async () => ({ status: "unknown" }) } });
  try {
    const res = await call(unknown.route, "/m/api/dsh-settings/account");
    assert.equal(res.status, 200);
    assert.equal(res.body.signedIn, false);
    assert.equal(res.body.status, "unknown");
  } finally { unknown.clean(); }
});

test("A1 模型提供商 GET DTO 收口：baseURL 清洗、无 settingsNs/settingsPath/apiKeyRef、keyStatus 三态、keyWritable 恒 false", async () => {
  const baseSentinel = "SENTINEL_QUERY_TOKEN";
  const profileSettings = {
    get: (ns) => ns === "llm-custom" ? {
      providers: {
        one: { baseURL: `https://user:pass@api.one.example/secret-path-SENTINEL?token=${baseSentinel}#frag`, apiKeyEnv: "REF_ONE", models: [{ id: "m1", name: "Model 1" }] },
        two: { baseURL: "https://api.two.example/v1", apiKeyEnv: "REF_TWO" },
        three: { baseURL: "https://api.three.example/v1", apiKeyEnv: "REF_THREE" },
        four: { baseURL: "file:///etc/passwd?secret=SHOULD_NOT_LEAK" },
      },
    } : undefined,
  };
  const llm = {
    async listProviders() { return [{ id: "deepseek-account", name: "DeepSeek Account" }]; },
    async listConfigurableProviders() {
      return [
        { provider: "provider-one", displayName: "One", settingsNs: "llm-custom", settingsPath: ["providers", "one"] },
        { provider: "provider-two", displayName: "Two", settingsNs: "llm-custom", settingsPath: ["providers", "two"] },
        { provider: "provider-three", displayName: "Three", settingsNs: "llm-custom", settingsPath: ["providers", "three"] },
        { provider: "provider-four", displayName: "Four", settingsNs: "llm-custom", settingsPath: ["providers", "four"] },
      ];
    },
  };
  const describeFailures = new Set(["REF_THREE"]);
  const h = createHarness({
    settings: profileSettings,
    llm,
    credentials: {
      describe: async (ref) => {
        if (describeFailures.has(ref)) throw new Error("credential service down");
        if (ref === "REF_ONE") return { configured: true, writable: true, masked: "MASK" };
        if (ref === "REF_TWO") return { configured: false, writable: true };
        return { configured: null };
      },
    },
  });
  try {
    const res = await call(h.route, "/m/api/llm-providers");
    assert.equal(res.status, 200);
    const byId = Object.fromEntries(res.body.providers.map((p) => [p.id, p]));
    assert.equal(byId["deepseek-account"].keyStatus, "unknown");
    assert.equal(Object.hasOwn(byId["deepseek-account"], "keyConfigured"), false);
    assert.equal(byId["provider-one"].keyStatus, "configured");
    assert.equal(byId["provider-one"].keyConfigured, true);
    assert.equal(byId["provider-one"].keyWritable, false, "不得由 credentials.writable 推导为 true");
    assert.equal(byId["provider-one"].baseURL, "https://api.one.example", "仅返回 origin，不含任意 path/query/userinfo");
    assert.equal(byId["provider-one"].catalogModels.length, 1);
    assert.equal(byId["provider-two"].keyStatus, "unconfigured");
    assert.equal(byId["provider-two"].keyConfigured, false);
    assert.equal(byId["provider-three"].keyStatus, "unknown", "凭据查询失败不得当未配置");
    assert.equal(Object.hasOwn(byId["provider-three"], "keyConfigured"), false);
    assert.equal(byId["provider-four"].keyStatus, "unknown");
    assert.equal(byId["provider-four"].baseURL, null, "非 http(s) 地址不得下发");
    for (const provider of res.body.providers) {
      assert.equal(provider.keyWritable, false);
      for (const forbidden of ["settingsNs", "settingsPath", "apiKeyRef", "keyWritable"]) {
        if (forbidden === "keyWritable") assert.equal(provider[forbidden], false);
        else assert.equal(Object.hasOwn(provider, forbidden), false, `DTO 不得含 ${forbidden}`);
      }
    }
    for (const leak of [baseSentinel, "user:pass", "secret-path-SENTINEL", "REF_ONE", "REF_TWO", "REF_THREE", "SHOULD_NOT_LEAK", "llm-custom", "MASK"]) {
      assert.equal(res.raw.includes(leak), false, `响应不得泄漏 ${leak}`);
    }
  } finally { h.clean(); }
});

test("A1 第三轮：账户 profile/balance 权限拒绝→403；null 重新确认/丢弃旧快照；组合权限→403/普通→503", async () => {
  const profileForbidden = createHarness({
    deepseekAccount: {
      getState: async () => ({ status: "credential-stored" }),
      getProfile: async () => { const e = new Error("owner only"); e.code = "account/owner-required"; throw e; },
      getBalance: async () => ({ status: "ready", value: [], bonusWallets: [] }),
    },
  });
  try {
    const res = await call(profileForbidden.route, "/m/api/dsh-settings/account");
    assert.equal(res.status, 403, "profile 权限拒绝必须 403，不得以 200 failed 假错误返回");
    assert.equal(res.body.error, "account-forbidden");
    assert.equal(res.raw.includes("profileStatus"), false);
  } finally { profileForbidden.clean(); }

  const balanceForbidden = createHarness({
    deepseekAccount: {
      getState: async () => ({ status: "credential-stored" }),
      getProfile: async () => ({ status: "ready", value: { name: "不应返回" } }),
      getBalance: async () => { const e = new Error("forbidden"); e.code = "forbidden"; throw e; },
    },
  });
  try {
    const res = await call(balanceForbidden.route, "/m/api/dsh-settings/account");
    assert.equal(res.status, 403);
    assert.equal(res.body.error, "account-forbidden");
    assert.equal(res.raw.includes("不应返回"), false);
  } finally { balanceForbidden.clean(); }

  // profile 返回 null 且状态变为 signed-out → 不沿用旧登录态
  let stateCalls = 0;
  const signedOutAfterNull = createHarness({
    deepseekAccount: {
      getState: async () => { stateCalls += 1; return { status: stateCalls === 1 ? "credential-stored" : "signed-out" }; },
      getProfile: async () => null,
      getBalance: async () => ({ status: "ready", value: [], bonusWallets: [] }),
    },
  });
  try {
    const res = await call(signedOutAfterNull.route, "/m/api/dsh-settings/account");
    assert.equal(res.status, 200);
    assert.equal(res.body.signedIn, false);
    assert.equal(res.body.status, "signed-out");
    assert.equal(stateCalls, 2, "null 后必须重新确认状态");
    assert.equal(res.raw.includes("profile"), false);
  } finally { signedOutAfterNull.clean(); }

  // balance 返回 null 但状态仍 credential-stored → 403 丢弃本次快照
  const stillStored = createHarness({
    deepseekAccount: {
      getState: async () => ({ status: "credential-stored" }),
      getProfile: async () => ({ status: "ready", value: { name: "旧资料" } }),
      getBalance: async () => null,
    },
  });
  try {
    const res = await call(stillStored.route, "/m/api/dsh-settings/account");
    assert.equal(res.status, 403, "null 且状态变化未确认必须丢弃快照");
    assert.equal(res.body.error, "account-forbidden");
    assert.equal(res.raw.includes("旧资料"), false);
  } finally { stillStored.clean(); }

  // 组合权限错误 → 403；普通异常 → 503
  const compForbidden = createHarness({ agentPresets: { compositionInventory: async () => { const e = new Error("owner required"); e.code = "owner-required"; throw e; } } });
  try {
    const res = await call(compForbidden.route, "/m/api/dsh-settings/agent-presets?id=standard");
    assert.equal(res.status, 403);
    assert.equal(res.body.error, "agent-presets-forbidden");
  } finally { compForbidden.clean(); }
  const compFailed = createHarness({ agentPresets: { compositionInventory: async () => { throw new Error("unexpected boom"); } } });
  try {
    const res = await call(compFailed.route, "/m/api/dsh-settings/agent-presets?id=standard");
    assert.equal(res.status, 503);
    assert.equal(res.body.error, "agent-preset-read-failed");
  } finally { compFailed.clean(); }
});

test("A1 第三轮：通用设置 locale=en 行标题/值本地化，无中文；Web Search 两凭据三态聚合", async () => {
  const en = createHarness({
    settings: { get: (ns) => ns === "ui-settings" ? { enabled: true } : ns === "session-log-deepseek" ? { enabled: false } : undefined },
    permissionPresets: { presets: { custom: { name: "自定义权限" } }, defaultSettings: () => ({ defaultPreset: "custom" }) },
  });
  try {
    const res = await call(en.route, "/m/api/dsh-settings/general?locale=en");
    assert.equal(res.status, 200);
    const byId = Object.fromEntries(res.body.rows.map((r) => [r.id, r]));
    assert.equal(byId["default-permission"].title, "Default session permission");
    assert.equal(byId["default-permission"].value, "custom", "英文模式中文权限名回退 ID");
    assert.equal(byId["code-work-view"].title, "Show code work view");
    assert.equal(byId["code-work-view"].value, "On");
    assert.equal(byId["session-log-upload"].value, "Off");
    assert.equal(byId["dsh-version"].title, "Current version");
    const titlesValues = res.body.rows.map((r) => `${r.title} ${r.value ?? ""}`).join(" ");
    assert.equal(/[\u4e00-\u9fff]/.test(titlesValues), false, "英文 rows 不得含中文");
  } finally { en.clean(); }

  // Web Search: one configured + other throws => configured
  const oneConfigured = createHarness({
    settings: { get: (ns) => ns === "web-search-deepseek" ? {} : ns === "web-deepseek-api" ? { searchApiKeyEnv: "REF_OK", fetchApiKeyEnv: "REF_FAIL" } : undefined },
    credentials: { describe: async (ref) => { if (ref === "REF_FAIL") throw new Error("down"); return { configured: true }; } },
  });
  try {
    const res = await call(oneConfigured.route, "/m/api/dsh-settings/plugin-cards");
    const card = res.body.cards.find((c) => c.id === "web-search");
    assert.equal(card.keyStatus, "configured");
    assert.equal(card.state, "configured");
  } finally { oneConfigured.clean(); }

  // one false + other throws => unknown (not unconfigured)
  const oneUnknown = createHarness({
    settings: { get: (ns) => ns === "web-search-deepseek" ? {} : ns === "web-deepseek-api" ? { searchApiKeyEnv: "REF_FALSE", fetchApiKeyEnv: "REF_FAIL" } : undefined },
    credentials: { describe: async (ref) => { if (ref === "REF_FAIL") throw new Error("down"); return { configured: false }; } },
  });
  try {
    const res = await call(oneUnknown.route, "/m/api/dsh-settings/plugin-cards");
    const card = res.body.cards.find((c) => c.id === "web-search");
    assert.equal(card.keyStatus, "unknown", "任一凭据失败不得误报未配置");
    assert.equal(card.state, "unknown");
  } finally { oneUnknown.clean(); }

  // missing fetch ref => unknown (not unconfigured)
  const missingRef = createHarness({
    settings: { get: (ns) => ns === "web-search-deepseek" ? {} : ns === "web-deepseek-api" ? { searchApiKeyEnv: "REF_FALSE" } : undefined },
    credentials: { describe: async () => ({ configured: false }) },
  });
  try {
    const res = await call(missingRef.route, "/m/api/dsh-settings/plugin-cards");
    const card = res.body.cards.find((c) => c.id === "web-search");
    assert.equal(card.keyStatus, "unknown", "凭据引用缺失不得误报未配置");
    assert.equal(card.state, "unknown");
  } finally { missingRef.clean(); }

  // both false => unconfigured
  const bothFalse = createHarness({
    settings: { get: (ns) => ns === "web-search-deepseek" ? {} : ns === "web-deepseek-api" ? { searchApiKeyEnv: "REF_A", fetchApiKeyEnv: "REF_B" } : undefined },
    credentials: { describe: async () => ({ configured: false }) },
  });
  try {
    const res = await call(bothFalse.route, "/m/api/dsh-settings/plugin-cards");
    const card = res.body.cards.find((c) => c.id === "web-search");
    assert.equal(card.keyStatus, "unconfigured");
    assert.equal(card.state, "unconfigured");
  } finally { bothFalse.clean(); }
});
