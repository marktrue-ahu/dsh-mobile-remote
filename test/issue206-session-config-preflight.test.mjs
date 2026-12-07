// GitLab #206（review P2）：POST /m/api/session-config 组合字段请求的原子性。
//
// 缺陷：旧实现先 `session.selectModel` → `applyPermissionPreset`，之后才校验
// `teamEnabled` 类型 / 团队能力 / `TEAM_PENDING` 锁；因此「合法模型 + 非法 teamEnabled」
// 或「团队写入进行中」会先改模型/权限再返回 400/409。
//
// 修复契约：模型、权限、团队的**校验全部前移**到任何 mutation 之前，全部通过后才执行；
// 任一项失败都是零副作用。纯团队请求（含休眠会话恢复）与单字段请求行为不变。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { apply } from "../lib/index.js";

const config = {
  path: "/m", authToken: "test-token-long-enough", cookieName: "dsh_mobile_token", trustedHosts: [],
  sessionTtlMs: 60000, rechargeUrl: "https://example.test", maxConnections: 4,
  pushUrls: [], pushCooldownMs: 1000, doneGraceMs: 1000, pushContent: "minimal",
  rateLimit: {}, lanBridge: { enabled: false }, approvalMode: "desktop",
};

/**
 * 同时具备模型/权限/团队三条写入路径的最小宿主。
 * @param {object} options 宿主变体。
 */
function harness({
  live = true,
  projection = { enabled: false, tasks: [] },
  registration = true,
  teamService = true,
  resumeFlipsLive = true,
  resumeResult,
  teamGate = false,
  setError,
  selectError,
  permissionNames = ["read-only", "workspace-write", "danger-full-access"],
  modelSelection = { provider: "openai-codex", model: "gpt-6-luna", reasoningEffort: "low" },
} = {}) {
  const routes = [];
  const modelCalls = [];
  const permissionWrites = [];
  const teamWrites = [];
  const order = [];
  const resumed = [];
  let isLive = live;
  let currentPermission = "workspace-write";
  let nextSelection = { ...modelSelection };
  const session = { id: "existing", header: { cwd: "/tmp" }, snapshotEvents: () => [] };
  const liveSession = session;
  const resolvedAgent = { id: "existing", session };
  const agents = {
    get: (id) => (isLive && id === "existing" ? resolvedAgent : undefined),
    list: () => [],
    roots: () => [],
    resume: async (request) => {
      resumed.push(request);
      if (resumeFlipsLive) isLive = true;
      return resumeResult === undefined ? { agent: resolvedAgent } : resumeResult;
    },
  };
  const permissionPresets = {
    names: permissionNames,
    current: () => currentPermission,
    apply: (_session, preset) => {
      permissionWrites.push(preset);
      order.push("permission");
      currentPermission = preset;
    },
  };
  const gateway = {
    async invokeRpc(endpoint, payload) {
      modelCalls.push({ endpoint, args: payload.args });
      if (endpoint === "session/selectModel") {
        order.push("model");
        if (selectError) return { ok: false, error: { code: "session/model-unavailable", message: "invalid model" } };
        const request = payload.args.request;
        nextSelection = {
          provider: request.provider,
          model: request.model,
          reasoningEffort: request.reasoningEffort ?? nextSelection.reasoningEffort,
        };
        return { ok: true, value: {} };
      }
      return { ok: true, value: {} };
    },
    async stream() {
      return (async function* () {
        yield { type: "baseline", value: { projections: { existing: { values: { modelSelection: { next: nextSelection } } } } } };
      })();
    },
  };
  const services = new Map([
    ["agents", agents],
    ["sessions", { get: (id) => (isLive && id === "existing" ? liveSession : undefined) }],
    ["sessionQuery", { readSession: async () => ({ events: [] }) }],
    ["permissionPresets", permissionPresets],
    [
      "sessionProjections",
      {
        registrations: new Map(registration ? [["agentTeam", {}]] : []),
        stateOf: (_session, name) => (name === "agentTeam" ? projection : undefined),
      },
    ],
    ["typertGateway", gateway],
  ]);
  let releaseTeam = () => {};
  let teamEnteredResolve = () => {};
  const teamEntered = new Promise((resolve) => { teamEnteredResolve = resolve; });
  const teamGatePromise = teamGate ? new Promise((resolve) => { releaseTeam = resolve; }) : null;
  if (teamService) {
    services.set("agentTeams", {
      isEnabled: () => projection.enabled === true,
      setEnabled: async (agent, enabled) => {
        teamWrites.push({ agentId: agent?.id, enabled });
        order.push("team");
        teamEnteredResolve();
        if (teamGatePromise) await teamGatePromise;
        if (setError) throw setError;
        projection.enabled = enabled;
      },
    });
  }
  const ctx = {
    webServer: { host: "127.0.0.1", port: 3080, register(route) { routes.push(route); return () => {}; } },
    logger: { info() {}, warn() {}, error() {} },
    get: (name) => services.get(name),
    provide: (name, value) => services.set(name, value),
    on: () => () => {},
    effect: (cb) => { const d = cb?.(); return typeof d === "function" ? d : () => {}; },
    inject() {}, waterfall: async () => "unavailable",
  };
  const dispose = apply(ctx, config);
  return {
    route: routes.find((r) => r.path === "/m/api").handler,
    modelCalls,
    permissionWrites,
    teamWrites,
    order,
    resumed,
    teamEntered,
    releaseTeam: () => releaseTeam(),
    dispose,
    projection,
  };
}

async function request(route, path, body) {
  const req = new EventEmitter();
  req.url = path; req.method = body === undefined ? "GET" : "POST";
  req.headers = { host: "127.0.0.1", "x-mobile-token": config.authToken, "content-type": "application/json" };
  req.socket = { remoteAddress: "127.0.0.1" };
  const res = new EventEmitter();
  let text = "";
  res.headersSent = false;
  res.writeHead = (status) => { res.statusCode = status; res.headersSent = true; };
  res.write = (value) => { text += value; return true; };
  res.end = (value) => { if (value) text += value; res.emit("finish"); };
  res.destroy = () => res.emit("close");
  const done = new Promise((resolve) => res.once("finish", resolve));
  route(req, res);
  if (body !== undefined) queueMicrotask(() => {
    req.emit("data", Buffer.from(JSON.stringify(body))); req.emit("end");
  });
  await done;
  return { status: res.statusCode, body: JSON.parse(text || "{}") };
}

const getConfig = (h) => request(h.route, "/m/api/session-config?sessionId=existing");

/** 断言三条写路径都没有被触发（零副作用）。 */
function assertNoMutations(h, { teamWrites = 0 } = {}) {
  assert.equal(h.modelCalls.length, 0, "模型选择 RPC 不应被调用");
  assert.equal(h.permissionWrites.length, 0, "权限预设不应被应用");
  assert.equal(h.teamWrites.length, teamWrites, "团队写入次数不符");
}

test("#206 混合请求：合法模型 + 非法 teamEnabled → 400 且零副作用", async () => {
  const h = harness();
  try {
    const before = await getConfig(h);
    assert.equal(before.body.config.model, "gpt-6-luna");
    assert.equal(before.body.config.reasoningEffort, "low");

    const result = await request(h.route, "/m/api/session-config", {
      sessionId: "existing", provider: "openai-codex", model: "gpt-6-luna", reasoningEffort: "high", teamEnabled: "yes",
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, "bad-request");
    assertNoMutations(h);

    const after = await getConfig(h);
    assert.equal(after.body.config.provider, "openai-codex");
    assert.equal(after.body.config.model, "gpt-6-luna");
    assert.equal(after.body.config.reasoningEffort, "low");
    assert.equal(after.body.config.permissionPreset, "workspace-write");
    assert.equal(after.body.config.teamMode.enabled, false);

    // 失败请求不得泄漏 TEAM_PENDING：同会话后续纯团队请求仍可成功。
    const ok = await request(h.route, "/m/api/session-config", { sessionId: "existing", teamEnabled: true });
    assert.equal(ok.status, 200);
    assert.equal(h.teamWrites.length, 1);
    assert.equal(ok.body.config.teamMode.enabled, true);
  } finally { h.dispose?.(); }
});

test("#206 混合请求：团队写入进行中（TEAM_PENDING）→ 409 且零副作用", async () => {
  const h = harness({ teamGate: true });
  try {
    // 先发一个纯团队请求并卡在内核 setEnabled 里，占住 pending 锁。
    const first = request(h.route, "/m/api/session-config", { sessionId: "existing", teamEnabled: true });
    await h.teamEntered;
    assert.equal(h.teamWrites.length, 1);

    const blocked = await request(h.route, "/m/api/session-config", {
      sessionId: "existing", provider: "openai-codex", model: "gpt-6-luna", reasoningEffort: "high",
      permissionPreset: "workspace-write", teamEnabled: false,
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, "team-pending");
    // 只有先行请求的那一次团队写入；混合请求没有改模型/权限/团队。
    assertNoMutations(h, { teamWrites: 1 });

    h.releaseTeam();
    const done = await first;
    assert.equal(done.status, 200);

    const after = await getConfig(h);
    assert.equal(after.body.config.model, "gpt-6-luna");
    assert.equal(after.body.config.reasoningEffort, "low");
    assert.equal(after.body.config.permissionPreset, "workspace-write");
    assert.equal(after.body.config.teamMode.enabled, true);
  } finally { h.dispose?.(); }
});

test("#206 混合请求：完全访问缺 confirmDanger → 400 且不改模型", async () => {
  const h = harness();
  try {
    const result = await request(h.route, "/m/api/session-config", {
      sessionId: "existing", provider: "openai-codex", model: "gpt-6-luna", permissionPreset: "danger-full-access",
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, "risk-confirmation-required");
    assertNoMutations(h);
    const after = await getConfig(h);
    assert.equal(after.body.config.model, "gpt-6-luna");
    assert.equal(after.body.config.permissionPreset, "workspace-write");
  } finally { h.dispose?.(); }
});

test("#206 混合请求：未知权限预设 → 400 且不改模型", async () => {
  const h = harness();
  try {
    const result = await request(h.route, "/m/api/session-config", {
      sessionId: "existing", provider: "openai-codex", model: "gpt-6-luna", permissionPreset: "bogus-preset",
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, "permission-apply-failed");
    assert.match(result.body.detail ?? "", /unknown permission preset/);
    assertNoMutations(h);
    const after = await getConfig(h);
    assert.equal(after.body.config.model, "gpt-6-luna");
    assert.equal(after.body.config.permissionPreset, "workspace-write");
  } finally { h.dispose?.(); }
});

test("#206 混合请求：宿主不支持团队 → 422 且不改模型", async () => {
  const h = harness({ teamService: false });
  try {
    const result = await request(h.route, "/m/api/session-config", {
      sessionId: "existing", provider: "openai-codex", model: "gpt-6-luna", teamEnabled: true,
    });
    assert.equal(result.status, 422);
    assert.equal(result.body.error, "team-mode-unsupported");
    assertNoMutations(h);
    const after = await getConfig(h);
    assert.equal(after.body.config.model, "gpt-6-luna");
  } finally { h.dispose?.(); }
});

test("#206 混合请求：休眠会话恢复失败 → 409 session-not-live 且不改模型", async () => {
  const h = harness({ live: false, resumeResult: null, resumeFlipsLive: false });
  try {
    const result = await request(h.route, "/m/api/session-config", {
      sessionId: "existing", provider: "openai-codex", model: "gpt-6-luna", reasoningEffort: "high", teamEnabled: true,
    });
    assert.equal(result.status, 409);
    assert.equal(result.body.error, "session-not-live");
    assert.equal(h.resumed.length, 1);
    assertNoMutations(h);
  } finally { h.dispose?.(); }
});

test("#206 组合成功：全部校验通过后按 模型→权限→团队 执行", async () => {
  const h = harness();
  try {
    const result = await request(h.route, "/m/api/session-config", {
      sessionId: "existing", provider: "openai-codex", model: "gpt-6-luna", reasoningEffort: "high",
      permissionPreset: "workspace-write", teamEnabled: true,
    });
    assert.equal(result.status, 200);
    assert.deepEqual(h.order, ["model", "permission", "team"]);
    assert.equal(h.modelCalls.length, 1);
    assert.deepEqual(h.modelCalls[0].args.request, {
      sessionId: "existing", provider: "openai-codex", model: "gpt-6-luna", reasoningEffort: "high",
    });
    assert.deepEqual(h.permissionWrites, ["workspace-write"]);
    assert.deepEqual(h.teamWrites, [{ agentId: "existing", enabled: true }]);
    assert.equal(result.body.config.model, "gpt-6-luna");
    assert.equal(result.body.config.reasoningEffort, "high");
    assert.equal(result.body.config.teamMode.enabled, true);
  } finally { h.dispose?.(); }
});

test("#206 纯团队请求不回归：活会话与休眠恢复路径", async () => {
  const live = harness();
  try {
    const result = await request(live.route, "/m/api/session-config", { sessionId: "existing", teamEnabled: true });
    assert.equal(result.status, 200);
    assert.deepEqual(live.teamWrites, [{ agentId: "existing", enabled: true }]);
    assert.equal(live.resumed.length, 0);
    assert.equal(live.modelCalls.length, 0);
  } finally { live.dispose?.(); }

  const dormant = harness({ live: false });
  try {
    const result = await request(dormant.route, "/m/api/session-config", { sessionId: "existing", teamEnabled: true });
    assert.equal(result.status, 200);
    assert.equal(dormant.resumed.length, 1);
    assert.equal(dormant.resumed[0].resumeSessionId, "existing");
    assert.deepEqual(dormant.teamWrites, [{ agentId: "existing", enabled: true }]);
    assert.equal(dormant.modelCalls.length, 0);
  } finally { dormant.dispose?.(); }
});

test("#206 单字段请求不回归：只改模型 / 只改权限", async () => {
  const h = harness();
  try {
    const modelOnly = await request(h.route, "/m/api/session-config", {
      sessionId: "existing", provider: "openai-codex", model: "gpt-6-luna", reasoningEffort: "high",
    });
    assert.equal(modelOnly.status, 200);
    assert.equal(h.modelCalls.length, 1);
    assert.equal(h.permissionWrites.length, 0);
    assert.equal(h.teamWrites.length, 0);

    const permissionOnly = await request(h.route, "/m/api/session-config", {
      sessionId: "existing", permissionPreset: "workspace-write",
    });
    assert.equal(permissionOnly.status, 200);
    assert.deepEqual(h.permissionWrites, ["workspace-write"]);
    assert.equal(h.modelCalls.length, 1); // 没有新增模型写入
    assert.equal(h.teamWrites.length, 0);
  } finally { h.dispose?.(); }
});
