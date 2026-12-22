// #183 审查遗留 1/2/3/4：跨手机插件互斥的**隔离假宿主**并发证据。
//
// 覆盖：
//   - 两手机并发、安装/升级/卸载两两交叉、不同插件名、spec 与 name 两条路径；
//   - 异步预检竞态（listBundles / inspect 都在闸门后）；
//   - 断言「只发生一次真实宿主调用」，另一个请求**立即** 409 并透出持有操作；
//   - 成功/失败/取消/异常/断线/重连/重启未知态，以及进行中进度仍可查；
//   - 手机自更新（宿主管理器通道与重启通道）与三条管理入口共用同一把锁；
//   - 重启遗留锁：只有事务终态能自动结算，其余 fail-closed 并给出可走通的人工恢复步骤。
//
// 全部使用假宿主（临时 HOME + 临时 profile + 注入 pluginManager），不碰运行中 profile、
// 不装/卸真实插件、不重启宿主、不出网（fetchImpl 默认直接拒绝）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { once } from 'node:events';

const BASE_HOME = mkdtempSync(join(tmpdir(), 'mutation-concurrency-'));
process.env.HOME = BASE_HOME;

const { apply } = await import('../lib/index.js');
const {
  acquireMutationLock, inspectMutationLock, MUTATION_LOCK_BUSY, MUTATION_LOCK_UNKNOWN,
  mutationHostIdentity, pluginMutationLockPath, readMutationLock, releaseMutationLock,
  transferMutationLock,
} = await import('../lib/plugins/plugin-mutation-lock.js');
const {
  readTransaction, releaseLock, transactionFile, updateLockPath, writeTransaction, readLock,
} = await import('../lib/update/plugin-update-transaction.js');
const { createPluginUpdateController } = await import('../lib/update/plugin-update-controller.js');

const AUTH = 'mutation-fixture-token-1234';
let seq = 0;

function tempHome(label) {
  const dir = join(BASE_HOME, `home-${label}-${seq++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function tempProfile(label, homeDir = BASE_HOME) {
  const dir = join(homeDir, `profile-${label}-${seq++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { 'dsh-mobile-remote': 'file:/fixture-old' } }));
  return dir;
}

// ── 隔离假宿主：/m/api 路由 + 注入 pluginManager ──────────────────────────
function harness({ homeDir, profileDir, manager = null, config = {}, pluginUpdates = {} } = {}) {
  process.env.HOME = homeDir;
  const routes = [];
  const logs = [];
  let cleanup;
  const ctx = {
    webServer: { host: '127.0.0.1', port: 39421, register(spec) { routes.push(spec); return () => {}; } },
    logger: { warn: (m) => logs.push(String(m)), info: (m) => logs.push(String(m)) },
    get(name) {
      if (name === 'profileContext') return { dir: profileDir, name: 'fixture-profile' };
      if (name === 'pluginManager') return manager;
      if (name === 'sessions') return { get: () => undefined, list: () => [] };
      return undefined;
    },
    provide() {}, inject() {}, on: () => () => {},
    effect(fn) { cleanup = fn(); return cleanup; },
  };
  apply(ctx, {
    path: '/m', authToken: AUTH, cookieName: 'dsh_mobile_token', trustedHosts: [],
    sessionTtlMs: 60_000, rechargeUrl: '', updateDir: '', updateProfileDir: profileDir,
    pluginUpdateManifest: 'off',
    maxConnections: 8, pushUrls: [], pushCooldownMs: 1, doneGraceMs: 1, pushContent: 'minimal',
    rateLimit: {}, lanBridge: { enabled: false, port: 39421, host: '127.0.0.1' },
    ...config,
  }, { pluginUpdates: { fetchImpl: async () => { throw new Error('no network in tests'); }, ...pluginUpdates } });
  const route = routes.find((r) => r.path === '/m/api' || (r.kind === 'prefix' && /\/api$/.test(r.path)));
  assert.ok(route, 'harness 必须注册 /m/api 路由');
  return { route, logs, homeDir, profileDir, dispose() { try { cleanup?.(); } catch { /* dispose best effort */ } } };
}

// ── HTTP 调用（可中断：用于模拟手机断线） ────────────────────────────────
function openRequest(route, path, { method = 'GET', body } = {}) {
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Readable.from(payload);
  Object.assign(req, {
    method, url: path,
    headers: { host: '127.0.0.1:39421', 'x-mobile-token': AUTH },
    socket: { remoteAddress: '127.0.0.1' },
  });
  const chunks = [];
  const res = new Writable({ write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); } });
  res.writeHead = (status) => { res.statusCode = status; return res; };
  const finished = once(res, 'finish').then(() => {
    const text = Buffer.concat(chunks).toString('utf8');
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 响应（HEAD/产物） */ }
    return { status: res.statusCode, body: json, text };
  });
  route.handler(req, res);
  return { req, res, finished };
}

const request = (route, path, options) => openRequest(route, path, options).finished;

// 宿主事务锁的仲裁走 `flock` + 子进程（lib/update/update-lock-arbiter.js），在**整机高负载**下
// 可能返回 lock-arbitration-unavailable（fail-closed）。这不是本用例要测的逻辑，
// 只对这类环境性失败重试一次，最终断言仍是期望的状态。
async function stable(run, tries = 3) {
  let result;
  for (let i = 0; i < tries; i += 1) {
    result = await run();
    const environmental = (result?.status === 500 && result?.body?.error === 'update-state-write-failed')
      || (result?.status === 409 && result?.body?.error === 'lock-arbitration-unavailable')
      || (result?.status === 409 && result?.body?.error === 'lock-arbitration-invalid');
    if (!environmental) return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return result;
}

async function waitFor(predicate, label) {
  for (let i = 0; i < 400; i += 1) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`等待超时：${label}`);
}

// ── 宿主清单与 pluginManager 假实现 ─────────────────────────────────────
const bundle = (name, overrides = {}) => ({
  name, version: '1.0.0', enabled: true, official: false, availability: 'profile',
  installed: true, optional: false, removable: true, rows: [], overrides: [], ...overrides,
});
const catalog = (name, version = '2.0.0') => bundle(name, {
  installed: false, availability: 'missing', version,
  installTarget: { spec: `${name}@${version}`, version },
});
const applied = (target) => ({ application: 'applied', changed: true, stage: 'install', target });

function fakeManager({ bundles, gates = {}, install = null, update = null, remove = null, inspect = null } = {}) {
  const calls = { list: 0, install: [], update: [], remove: [], inspect: [], cancel: [] };
  const wait = async (kind) => { const gate = gates[kind]; if (gate) await gate(); };
  return {
    calls,
    manager: {
      async listBundles() { calls.list += 1; await wait('listBundles'); return typeof bundles === 'function' ? bundles() : bundles; },
      async installBundle(spec, options) {
        calls.install.push({ spec, options });
        await wait('install');
        if (install) return install(spec, options);
        return applied(spec);
      },
      async updateBundle(name, version, options) {
        calls.update.push({ name, version, options });
        await wait('update');
        if (update) return update(name, version, options);
        return { application: 'applied', changed: true, from: '1.0.0', to: version };
      },
      async removeBundle(name) {
        calls.remove.push(name);
        await wait('remove');
        if (remove) return remove(name);
        return applied(name);
      },
      async inspect(spec, options) {
        calls.inspect.push({ spec, options });
        await wait('inspect');
        if (inspect) return inspect(spec);
        return { status: 'accepted', name: 'dsh-spec', version: '1.0.0' };
      },
      async cancelInstall(opId) { calls.cancel.push(opId); return { status: 'cancelled' }; },
    },
  };
}

const SPEC = 'https://example.test/dsh-plugin-1.0.0.tgz';

// ── 1. 两手机并发：一个进行中，另一个立即 409 ────────────────────────────
test('两手机并发：安装进行中时另一手机的卸载/升级/同名安装都立即 409，且只有一次真实宿主调用', async () => {
  const homeDir = tempHome('two-phones');
  const profileDir = tempProfile('two-phones', homeDir);
  let releaseInstall;
  const installGate = new Promise((resolve) => { releaseInstall = resolve; });
  const { manager, calls } = fakeManager({
    bundles: () => [catalog('dsh-a'), bundle('dsh-up', { update: 'registry' }), bundle('dsh-rm', { removable: true })],
    gates: { install: () => installGate },
  });
  const h = harness({ homeDir, profileDir, manager });
  try {
    const started = await request(h.route, '/m/api/plugin-inventory/install', { method: 'POST', body: { name: 'dsh-a' } });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal(readMutationLock({ profileDir })?.lock.opId, started.body.operation.opId);

    for (const [path, body] of [
      ['/m/api/plugin-inventory/uninstall', { name: 'dsh-rm' }],
      ['/m/api/plugin-inventory/update', { name: 'dsh-up', version: '2.0.0' }],
      ['/m/api/plugin-inventory/install', { name: 'dsh-a' }],
      ['/m/api/plugin-inventory/install', { spec: SPEC }],
    ]) {
      const conflict = await request(h.route, path, { method: 'POST', body });
      assert.equal(conflict.status, 409, `${path} 必须立即 409`);
      assert.equal(conflict.body.error, MUTATION_LOCK_BUSY, path);
      assert.equal(conflict.body.operation.opId, started.body.operation.opId, path);
      assert.equal(conflict.body.operation.action, 'install', path);
      assert.equal(conflict.body.operation.name, 'dsh-a', path);
      assert.equal(conflict.body.recovery, null, '进行中的锁不是重启遗留锁');
    }
    // 只有一次真实宿主**写**调用；被拒的请求最多只做过只读预检（listBundles/inspect）。
    assert.deepEqual(calls.install.map((c) => c.spec), ['dsh-a@2.0.0']);
    assert.equal(calls.update.length, 0);
    assert.equal(calls.remove.length, 0);

    // 进行中进度仍可查（另一台手机凭 409 里的 opId 就能看到）。
    const progress = await request(h.route, `/m/api/plugin-inventory/op?opId=${started.body.operation.opId}`);
    assert.equal(progress.status, 200);
    assert.equal(progress.body.operation.status, 'running');
    assert.equal(progress.body.operation.name, 'dsh-a');
    const view = await request(h.route, '/m/api/plugin-inventory/mutation');
    assert.equal(view.body.lock.lock.opId, started.body.operation.opId);
    assert.equal(view.body.lock.lock.state, 'running');

    releaseInstall();
    await waitFor(() => readMutationLock({ profileDir }) === null, '安装结束释放锁');
    const after = await request(h.route, '/m/api/plugin-inventory/uninstall', { method: 'POST', body: { name: 'dsh-rm' } });
    assert.equal(after.status, 200);
    assert.deepEqual(calls.remove, ['dsh-rm']);
    await waitFor(() => readMutationLock({ profileDir }) === null, '卸载结束释放锁');
  } finally { releaseInstall?.(); h.dispose(); }
});

// ── 2. 三操作两两交叉 + name/spec 两条路径 ──────────────────────────────
test('三操作两两交叉（含 spec/name 两条安装路径）：先到者独占，另一个 409 且零宿主调用', async () => {
  const cases = [
    { label: 'install-name/update', first: { path: '/m/api/plugin-inventory/install', body: { name: 'dsh-a' }, key: 'install' }, second: { path: '/m/api/plugin-inventory/update', body: { name: 'dsh-up', version: '2.0.0' }, key: 'update' } },
    { label: 'install-name/uninstall', first: { path: '/m/api/plugin-inventory/install', body: { name: 'dsh-a' }, key: 'install' }, second: { path: '/m/api/plugin-inventory/uninstall', body: { name: 'dsh-rm' }, key: 'remove' } },
    { label: 'install-spec/install-name', first: { path: '/m/api/plugin-inventory/install', body: { spec: SPEC }, key: 'install' }, second: { path: '/m/api/plugin-inventory/install', body: { name: 'dsh-b' }, key: 'install' } },
    { label: 'update/install-name', first: { path: '/m/api/plugin-inventory/update', body: { name: 'dsh-up', version: '2.0.0' }, key: 'update' }, second: { path: '/m/api/plugin-inventory/install', body: { name: 'dsh-b' }, key: 'install' } },
    { label: 'update/uninstall', first: { path: '/m/api/plugin-inventory/update', body: { name: 'dsh-up', version: '2.0.0' }, key: 'update' }, second: { path: '/m/api/plugin-inventory/uninstall', body: { name: 'dsh-rm' }, key: 'remove' } },
    { label: 'uninstall/install-spec', first: { path: '/m/api/plugin-inventory/uninstall', body: { name: 'dsh-rm' }, key: 'remove' }, second: { path: '/m/api/plugin-inventory/install', body: { spec: SPEC }, key: 'install' } },
  ];
  for (const item of cases) {
    const homeDir = tempHome(`cross-${item.label.replace(/\W+/g, '-')}`);
    const profileDir = tempProfile('cross', homeDir);
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    const { manager, calls } = fakeManager({
      bundles: () => [catalog('dsh-a'), catalog('dsh-b'), bundle('dsh-up', { update: 'registry' }), bundle('dsh-rm', { removable: true })],
      gates: { [item.first.key]: () => firstGate },
    });
    const h = harness({ homeDir, profileDir, manager });
    try {
      const first = await request(h.route, item.first.path, { method: 'POST', body: item.first.body });
      assert.equal(first.status, 200, `${item.label} 先到者应获准：${JSON.stringify(first.body)}`);
      const firstCalls = { install: calls.install.length, update: calls.update.length, remove: calls.remove.length };
      const conflict = await request(h.route, item.second.path, { method: 'POST', body: item.second.body });
      assert.equal(conflict.status, 409, `${item.label} 后到者必须 409`);
      assert.equal(conflict.body.error, MUTATION_LOCK_BUSY, item.label);
      assert.equal(conflict.body.operation.opId, first.body.operation.opId, item.label);
      assert.deepEqual({ install: calls.install.length, update: calls.update.length, remove: calls.remove.length }, firstCalls, `${item.label} 被拒请求不得调用宿主`);
      releaseFirst();
      await waitFor(() => readMutationLock({ profileDir }) === null, `${item.label} 先到者释放锁`);
      const retry = await request(h.route, item.second.path, { method: 'POST', body: item.second.body });
      assert.equal(retry.status, 200, `${item.label} 结束重试应成功：${JSON.stringify(retry.body)}`);
      await waitFor(() => readMutationLock({ profileDir }) === null, `${item.label} 重试结束释放锁`);
    } finally { releaseFirst?.(); h.dispose(); }
  }
});

// ── 3. 异步预检竞态：两个请求都通过预检后只有一个获锁 ────────────────────
test('异步预检竞态（name 与 spec 两条路径）：都通过预检后只有一个获锁，另一个 409，宿主只被调用一次', async () => {
  for (const mode of ['name', 'spec']) {
    const homeDir = tempHome(`race-${mode}`);
    const profileDir = tempProfile('race', homeDir);
    let arrived = 0;
    let openGate;
    const gate = new Promise((resolve) => { openGate = resolve; });
    const gateFn = async () => { arrived += 1; if (arrived >= 2) openGate(); await gate; };
    const { manager, calls } = fakeManager({
      bundles: () => [catalog('dsh-a'), catalog('dsh-b'), bundle('dsh-rm', { removable: true })],
      gates: mode === 'name' ? { listBundles: gateFn } : { inspect: gateFn },
    });
    const h = harness({ homeDir, profileDir, manager });
    try {
      const firstPath = mode === 'name' ? { body: { name: 'dsh-a' } } : { body: { spec: SPEC } };
      const secondPath = mode === 'name' ? { body: { name: 'dsh-b' } } : { body: { spec: 'https://example.test/dsh-plugin-b-1.0.0.tgz' } };
      const [a, b] = await Promise.all([
        request(h.route, '/m/api/plugin-inventory/install', { method: 'POST', ...firstPath }),
        request(h.route, '/m/api/plugin-inventory/install', { method: 'POST', ...secondPath }),
      ]);
      const statuses = [a.status, b.status].sort();
      assert.deepEqual(statuses, [200, 409], `${mode} 路径必须正好一胜一负`);
      const loser = a.status === 409 ? a : b;
      const winner = a.status === 200 ? a : b;
      assert.equal(loser.body.error, MUTATION_LOCK_BUSY, mode);
      assert.equal(loser.body.operation.opId, winner.body.operation.opId, mode);
      assert.equal(calls.install.length, 1, `${mode} 路径只允许一次真实宿主调用`);
      assert.equal(calls.install[0].spec.startsWith('https://') ? 'spec' : 'name', mode);
      // 收尾：释放被闸门挡住的胜者，锁必须回到空。
      openGate();
      await waitFor(() => readMutationLock({ profileDir }) === null, `${mode} 路径胜者结束释放锁`);
    } finally { openGate?.(); h.dispose(); }
  }
});

// ── 4. 断线不释放；重连仍 409；进度可查 ─────────────────────────────────
test('手机断线：进行中的锁不释放，重连后仍 409 且进度仍可查；宿主写入完成后才释放', async () => {
  const homeDir = tempHome('disconnect');
  const profileDir = tempProfile('disconnect', homeDir);
  let releaseInstall;
  const installGate = new Promise((resolve) => { releaseInstall = resolve; });
  const { manager } = fakeManager({
    bundles: () => [catalog('dsh-a'), bundle('dsh-rm', { removable: true })],
    gates: { install: () => installGate },
  });
  const h = harness({ homeDir, profileDir, manager });
  try {
    const pending = openRequest(h.route, '/m/api/plugin-inventory/install', { method: 'POST', body: { name: 'dsh-a' } });
    await waitFor(() => readMutationLock({ profileDir }) !== null, '安装获锁');
    const held = readMutationLock({ profileDir });
    // 手机侧 socket 断掉（响应丢失）：宿主的锁生命周期不绑连接。
    pending.res.destroy();
    assert.equal(readMutationLock({ profileDir })?.lock.opId, held.lock.opId);
    // 重连后仍是 409，不是「锁没了可以重来」。
    const conflict = await request(h.route, '/m/api/plugin-inventory/uninstall', { method: 'POST', body: { name: 'dsh-rm' } });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.operation.opId, held.lock.opId);
    const progress = await request(h.route, `/m/api/plugin-inventory/op?opId=${held.lock.opId}`);
    assert.equal(progress.body.operation.status, 'running');
    releaseInstall();
    await waitFor(() => readMutationLock({ profileDir }) === null, '宿主写入结束后释放锁');
    const done = await request(h.route, `/m/api/plugin-inventory/op?opId=${held.lock.opId}`);
    assert.equal(done.body.operation.status, 'succeeded');
    const retry = await request(h.route, '/m/api/plugin-inventory/uninstall', { method: 'POST', body: { name: 'dsh-rm' } });
    assert.equal(retry.status, 200);
  } finally { releaseInstall?.(); h.dispose(); }
});

// ── 5. 成功/失败/取消/异常后都必须释放 ─────────────────────────────────
test('成功/失败/取消/异常四种收尾都释放锁，随后可立即开始新操作', async () => {
  const modes = ['success', 'failed', 'cancelled', 'exception'];
  for (const mode of modes) {
    const homeDir = tempHome(`settle-${mode}`);
    const profileDir = tempProfile('settle', homeDir);
    let releaseInstall;
    const installGate = new Promise((resolve) => { releaseInstall = resolve; });
    const { manager, calls } = fakeManager({
      bundles: () => [catalog('dsh-a'), bundle('dsh-rm', { removable: true })],
      gates: { install: () => installGate },
      install: () => {
        if (mode === 'failed') return { application: 'failed', changed: false, error: { code: 'incompatible-version' }, stage: 'install', target: 'dsh-a' };
        if (mode === 'cancelled') return { application: 'cancelled', changed: false, stage: 'install', target: 'dsh-a' };
        if (mode === 'exception') throw new Error('host exploded');
        return applied('dsh-a');
      },
    });
    const h = harness({ homeDir, profileDir, manager });
    try {
      const started = await request(h.route, '/m/api/plugin-inventory/install', { method: 'POST', body: { name: 'dsh-a' } });
      assert.equal(started.status, 200);
      const opId = started.body.operation.opId;
      if (mode === 'cancelled') {
        const cancel = await request(h.route, '/m/api/plugin-inventory/op/cancel', { method: 'POST', body: { opId } });
        assert.equal(cancel.status, 200);
        assert.equal(calls.cancel[0], opId);
        assert.equal(readMutationLock({ profileDir })?.lock.opId, opId, '取消请求本身不解锁，等宿主写入 settle');
      }
      releaseInstall();
      await waitFor(() => readMutationLock({ profileDir }) === null, `${mode} 收尾后释放锁`);
      const op = await request(h.route, `/m/api/plugin-inventory/op?opId=${opId}`);
      assert.equal(op.body.operation.status, mode === 'success' ? 'succeeded' : mode === 'failed' ? 'failed' : mode === 'cancelled' ? 'cancelled' : 'failed', mode);
      if (mode === 'exception') assert.equal(op.body.operation.outcomeUnknown, true, '异常逃逸不得谎称已知结果');
      const next = await request(h.route, '/m/api/plugin-inventory/uninstall', { method: 'POST', body: { name: 'dsh-rm' } });
      assert.equal(next.status, 200, `${mode} 之后必须能立即重试`);
      await waitFor(() => readMutationLock({ profileDir }) === null, `${mode} 重试结束释放锁`);
    } finally { releaseInstall?.(); h.dispose(); }
  }
});

// ── 5.5 锁不可读/不可发布：不得冒充「已有操作在进行」 ─────────────────────
test('锁不可读/不可发布（管理入口）：503 lock-unavailable，不声称有操作、不调用宿主、不登记操作', async () => {
  const homeDir = tempHome('lock-unreadable');
  const profileDir = tempProfile('lock-unreadable', homeDir);
  const { manager, calls } = fakeManager({ bundles: () => [catalog('dsh-a')] });
  const h = harness({ homeDir, profileDir, manager });
  try {
    // 锁文件存在但记录不可解析（半写窗口 / 写入故障 / 损坏）：既不能判定 busy，也不能判定 unknown。
    writeFileSync(pluginMutationLockPath(profileDir), 'not-json');
    const rejected = await request(h.route, '/m/api/plugin-inventory/install', { method: 'POST', body: { name: 'dsh-a' } });
    assert.equal(rejected.status, 503, JSON.stringify(rejected.body));
    assert.equal(rejected.body.error, 'plugin-mutation-lock-unavailable');
    assert.equal(rejected.body.operation ?? null, null, '不得透出持有操作（根本没有可证明的持有者）');
    assert.equal(rejected.body.lock ?? null, null);
    assert.doesNotMatch(rejected.body.message ?? '', /已有插件/, '不得编造「已有插件操作正在进行」');
    assert.equal(calls.install.length, 0, '锁不可读时不得调用宿主');
    // 清理损坏的锁记录后立即可正常开始，说明被拒请求没有登记任何操作。
    rmSync(pluginMutationLockPath(profileDir), { force: true });
    const accepted = await request(h.route, '/m/api/plugin-inventory/install', { method: 'POST', body: { name: 'dsh-a' } });
    assert.equal(accepted.status, 200);
    await waitFor(() => readMutationLock({ profileDir }) === null, '安装结束释放锁');
    assert.equal(calls.install.length, 1);
  } finally { h.dispose(); rmSync(pluginMutationLockPath(profileDir), { force: true }); }
});

// ── 6. 重启遗留锁（无事务证据）：fail-closed + 可走通的人工恢复 ──────────
test('重启遗留锁（无事务证据）：409 result-unknown、不表述成功/回滚、不自动解锁，人工删除锁文件后可重试', async () => {
  const homeDir = tempHome('restart-unknown');
  const profileDir = tempProfile('restart-unknown', homeDir);
  const otherHost = { pid: 999_999, start: '424242' };
  const leftover = acquireMutationLock({ profileDir, action: 'update', name: 'dsh-ghost', opId: 'ghost-op', identity: otherHost });
  assert.equal(leftover.ok, true);
  const { manager, calls } = fakeManager({ bundles: () => [bundle('dsh-rm', { removable: true })] });
  const h = harness({ homeDir, profileDir, manager });
  try {
    const conflict = await request(h.route, '/m/api/plugin-inventory/uninstall', { method: 'POST', body: { name: 'dsh-rm' } });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, MUTATION_LOCK_UNKNOWN);
    assert.equal(conflict.body.operation.state, 'unknown-after-restart');
    assert.match(conflict.body.message, /不能视为成功/);
    assert.match(conflict.body.message, /不能视为已回滚/);
    assert.equal(calls.remove.length, 0, '未知态绝不能启动真实宿主写入');
    // 恢复步骤必须可执行：给出确切的锁文件名与删除命令；并明确不会自动判定结果。
    assert.equal(conflict.body.recovery.state, 'manual-verification-required');
    assert.equal(conflict.body.recovery.automaticRecovery, false);
    const steps = conflict.body.recovery.steps.join('\n');
    assert.match(steps, new RegExp(`rm -f ${pluginMutationLockPath(profileDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(steps, /不会被判定为成功/);
    // 查询端点给出同样的恢复视图与事务事实；不会自动移除。
    const view = await request(h.route, '/m/api/plugin-inventory/mutation');
    assert.equal(view.status, 200);
    assert.equal(view.body.recovery.state, 'manual-verification-required');
    assert.equal(view.body.transaction, null);
    assert.deepEqual(readMutationLock({ profileDir })?.lock.opId, 'ghost-op');
    assert.equal((await request(h.route, '/m/api/plugin-inventory/mutation', { method: 'POST' })).status, 405, '恢复只能人工执行，没有手机侧一键解锁');
    // 人工按步骤删除锁文件后可立即重试。
    rmSync(pluginMutationLockPath(profileDir), { force: true });
    const retry = await request(h.route, '/m/api/plugin-inventory/uninstall', { method: 'POST', body: { name: 'dsh-rm' } });
    assert.equal(retry.status, 200);
    assert.deepEqual(calls.remove, ['dsh-rm']);
    await waitFor(() => readMutationLock({ profileDir }) === null, '重试结束释放锁');
  } finally { rmSync(pluginMutationLockPath(profileDir), { force: true }); h.dispose(); }
});

// ── 7. 重启 + 事务终态：自动结算（唯一自动恢复路径） ────────────────────
test('重启遗留锁（事务已终态）：启动按权威证据结算并放行；事务未终态则继续 fail-closed', async () => {
  for (const [phase, shouldRelease] of [['settled', true], ['failed', true], ['rolled-back', true], ['restart-pending', false], ['installing', false]]) {
    const homeDir = tempHome(`restart-${phase}`);
    const profileDir = tempProfile('restart-tx', homeDir);
    const opId = `self-update-${phase}`;
    // 上一个宿主进程（外部监督器路径）：锁已交接到 supervisor scope，宿主随后重启。
    const otherHost = { pid: 888_881, start: '1337' };
    const leftover = acquireMutationLock({ profileDir, action: 'update', name: 'dsh-mobile-remote', opId, scope: 'self-update-supervisor', identity: otherHost });
    assert.equal(leftover.ok, true);
    const txFile = transactionFile(homeDir);
    mkdirSync(join(homeDir, '.dsh', 'mobile-remote'), { recursive: true });
    writeTransaction(txFile, { opId, phase, rolledBack: phase === 'rolled-back', lease: { generation: 'fixture' }, result: { ok: phase === 'settled' } });
    const { manager, calls } = fakeManager({ bundles: () => [bundle('dsh-rm', { removable: true })] });
    // 新宿主进程启动（同一 profile，同一 HOME）。
    const h = harness({ homeDir, profileDir, manager });
    try {
      const lockAfterStartup = readMutationLock({ profileDir });
      if (shouldRelease) {
        assert.equal(lockAfterStartup, null, `${phase}：事务已终态，启动必须结算遗留锁`);
        const op = await request(h.route, '/m/api/plugin-inventory/uninstall', { method: 'POST', body: { name: 'dsh-rm' } });
        assert.equal(op.status, 200, `${phase}：结算后必须能正常操作`);
        assert.deepEqual(calls.remove, ['dsh-rm']);
        await waitFor(() => readMutationLock({ profileDir }) === null, `${phase} 操作结束释放锁`);
      } else {
        assert.equal(lockAfterStartup?.error, MUTATION_LOCK_UNKNOWN, `${phase}：未终态不得解锁`);
        const conflict = await request(h.route, '/m/api/plugin-inventory/uninstall', { method: 'POST', body: { name: 'dsh-rm' } });
        assert.equal(conflict.status, 409);
        assert.equal(conflict.body.error, MUTATION_LOCK_UNKNOWN);
        assert.equal(calls.remove.length, 0);
        // 查询端点能说明「这条锁对应的事务还没终态」，不冒充成功。
        const view = await request(h.route, '/m/api/plugin-inventory/mutation');
        assert.equal(view.body.transaction.opId, opId);
        assert.equal(view.body.transaction.phase, phase);
        assert.equal(view.body.transaction.terminal, false);
      }
    } finally { h.dispose(); rmSync(pluginMutationLockPath(profileDir), { force: true }); }
  }
});

// ── 8. 手机自更新覆盖全事务（宿主管理器通道） ──────────────────────────
const REPOSITORY_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const VERSION_PARTS = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(REPOSITORY_VERSION);
assert.ok(VERSION_PARTS, `仓库版本不可解析：${REPOSITORY_VERSION}`);
const REPOSITORY_CHANNEL = VERSION_PARTS[4] ? VERSION_PARTS[4].split('.')[0] : 'latest';
const CANDIDATE_CORE = `${+VERSION_PARTS[1]}.${+VERSION_PARTS[2]}.${+VERSION_PARTS[3] + 1}`;
const CANDIDATE_PLUGIN = VERSION_PARTS[4] ? `${CANDIDATE_CORE}-${VERSION_PARTS[4]}` : CANDIDATE_CORE;
const CANDIDATE_CARRIER = `${CANDIDATE_PLUGIN}-app`;
const CANDIDATE_APP = `${CANDIDATE_CORE}+70`;
const PLUGIN_PACKAGE = '@marktrue/dsh-mobile-remote';
const NPM_DOCS = new Map([
  [PLUGIN_PACKAGE, { 'dist-tags': { latest: '3.2.1-alpha.1', alpha: CANDIDATE_PLUGIN, [REPOSITORY_CHANNEL]: CANDIDATE_PLUGIN, app: CANDIDATE_CARRIER } }],
  [`${PLUGIN_PACKAGE}@${CANDIDATE_PLUGIN}`, {
    version: CANDIDATE_PLUGIN,
    dist: { integrity: `sha512-${Buffer.from('plugin').toString('base64')}` },
    contentSha256: 'c'.repeat(64),
    optionalDependencies: { [`${PLUGIN_PACKAGE}-app`]: `npm:${PLUGIN_PACKAGE}@${CANDIDATE_CARRIER}` },
  }],
  [`${PLUGIN_PACKAGE}@${CANDIDATE_CARRIER}`, {
    version: CANDIDATE_CARRIER, appVersion: CANDIDATE_APP, pluginContentSha256: 'c'.repeat(64),
    dist: { integrity: `sha512-${Buffer.from('carrier').toString('base64')}` },
  }],
]);
const npmPackageView = async (spec) => NPM_DOCS.get(spec) ?? null;

test('手机自更新（宿主管理器通道）覆盖全事务：进行中管理操作全 409，事务 settle 后才释放', async () => {
  const homeDir = tempHome('self-host-manager');
  const profileDir = tempProfile('self-host-manager', homeDir);
  let releaseUpdate;
  const updateGate = new Promise((resolve) => { releaseUpdate = resolve; });
  const jobs = [];
  const { manager, calls } = fakeManager({
    bundles: () => [catalog('dsh-new'), bundle('dsh-rm', { removable: true }), bundle('dsh-up', { update: 'registry' })],
  });
  const h = harness({
    homeDir, profileDir, manager,
    config: { pluginUpdateManifest: 'npm' },
    pluginUpdates: {
      npmPackageView,
      // 注入宿主管理器结论：探测是异步的，首请求可能还没 settle；不能靠环境变量
      // DSH_PROFILE 等让测试在开发机上碰巧变绿（CI 未设置 DSH_* 时必红）。
      hostCapabilities: { managerAvailable: true, updatable: true, state: 'ready', channel: 'host-manager', hmrAvailable: false, hmrReason: '', managerReason: '', installedVersion: '', packageName: PLUGIN_PACKAGE },
      capabilities: () => ({ canSelfUpdate: true, updateChannel: 'host-manager' }),
      schedule: (fn) => { jobs.push(fn); },
      runHostUpdate: async () => { await updateGate; return { ok: true }; },
    },
  });
  try {
    const accepted = await stable(() => request(h.route, '/m/api/plugin-update', { method: 'POST', body: { opId: 'self-update-accepted' } }));
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.action, 'accepted');
    assert.equal(jobs.length, 1, '自更新已受理但 worker 尚未运行');
    // 事务仍在进行：三条管理入口都必须 409，且都不能调用宿主。
    for (const [path, body] of [
      ['/m/api/plugin-inventory/install', { name: 'dsh-new' }],
      ['/m/api/plugin-inventory/uninstall', { name: 'dsh-rm' }],
      ['/m/api/plugin-inventory/update', { name: 'dsh-up', version: '2.0.0' }],
    ]) {
      const conflict = await request(h.route, path, { method: 'POST', body });
      assert.equal(conflict.status, 409, path);
      assert.equal(conflict.body.error, MUTATION_LOCK_BUSY, path);
      assert.equal(conflict.body.operation.action, 'update', path);
      assert.equal(conflict.body.operation.name, PLUGIN_PACKAGE, path);
    }
    assert.equal(calls.install.length, 0);
    assert.equal(calls.remove.length, 0);
    // 自更新进度仍可查（手机端自己的上报通道）。
    const status = await request(h.route, '/m/api/plugin-inventory/mutation');
    assert.equal(status.body.lock.lock.scope, 'plugin-management');
    // 事务 settle 之后才释放。
    releaseUpdate();
    await jobs[0]();
    await waitFor(() => readMutationLock({ profileDir }) === null, '宿主管理器自更新 settle 后释放锁');
    const after = await request(h.route, '/m/api/plugin-inventory/uninstall', { method: 'POST', body: { name: 'dsh-rm' } });
    assert.equal(after.status, 200);
    await waitFor(() => readMutationLock({ profileDir }) === null, '卸载结束释放锁');
  } finally { releaseUpdate?.(); h.dispose(); }
});

test('手机自更新（重启通道）覆盖全事务：restart-pending 期间持锁，宿主重启后按事务终态结算', async () => {
  const homeDir = tempHome('self-restart');
  const profileDir = tempProfile('self-restart', homeDir);
  const jobs = [];
  const { manager, calls } = fakeManager({ bundles: () => [bundle('dsh-rm', { removable: true })] });
  const h = harness({
    homeDir, profileDir, manager,
    config: { pluginUpdateManifest: 'npm' },
    pluginUpdates: {
      npmPackageView,
      capabilities: () => ({ canSelfUpdate: true, updateChannel: 'restart' }),
      schedule: (fn) => { jobs.push(fn); },
      restartForm: () => 'web-foreground',
      runSelfUpdate: async () => ({ ok: true, step: 'restart', transaction: { phase: 'restart-pending' } }),
    },
  });
  try {
    const accepted = await stable(() => request(h.route, '/m/api/plugin-update', { method: 'POST', body: { opId: 'self-update-restart' } }));
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(jobs.length, 1);
    // 交接完成后锁记录标记为 supervisor scope，仍持有。
    const held = readMutationLock({ profileDir });
    assert.ok(held, '重启通道必须持续持锁到监督器收尾');
    assert.equal(held.lock.scope, 'self-update-supervisor');
    assert.equal(held.lock.opId, accepted.body.opId);
    // worker 返回 ok（事务仍是 restart-pending）→ 释放锁必须被拒绝（监督器仍拥有事务）。
    await jobs[0]();
    assert.ok(readMutationLock({ profileDir }), 'restart-pending 未终态时不得释放锁');
    const conflict = await request(h.route, '/m/api/plugin-inventory/uninstall', { method: 'POST', body: { name: 'dsh-rm' } });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.operation.action, 'update');
    assert.equal(calls.remove.length, 0);

    // 模拟宿主重启 + 监督器把事务写成终态：新进程启动时必须结算遗留锁。
    const path = pluginMutationLockPath(profileDir);
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    raw.hostPid = 777_777; raw.hostStart = '99';
    writeFileSync(path, JSON.stringify(raw));
    writeTransaction(transactionFile(homeDir), {
      opId: accepted.body.opId, phase: 'settled', result: { ok: true }, rolledBack: false, lease: { generation: 'fixture' },
    });
    const restarted = harness({ homeDir, profileDir, manager });
    try {
      assert.equal(readMutationLock({ profileDir }), null, '终态事务必须结算遗留锁');
      const op = await request(restarted.route, '/m/api/plugin-inventory/uninstall', { method: 'POST', body: { name: 'dsh-rm' } });
      assert.equal(op.status, 200);
      assert.deepEqual(calls.remove, ['dsh-rm']);
      await waitFor(() => readMutationLock({ profileDir }) === null, '重启后操作结束释放锁');
    } finally { restarted.dispose(); }
  } finally { rmSync(pluginMutationLockPath(profileDir), { force: true }); h.dispose(); }
});

test('自更新入口同样结算遗留锁：事务已终态时不会被一把已结束的锁挡住（不误报结果未知）', async () => {
  const homeDir = tempHome('self-reconcile');
  const profileDir = tempProfile('self-reconcile', homeDir);
  const jobs = [];
  const { manager } = fakeManager({ bundles: () => [] });
  const settledOpId = 'self-update-settled';
  mkdirSync(join(homeDir, '.dsh', 'mobile-remote'), { recursive: true });
  writeTransaction(transactionFile(homeDir), { opId: settledOpId, phase: 'settled', result: { ok: true }, lease: { generation: 'fixture' } });
  const h = harness({
    homeDir, profileDir, manager,
    config: { pluginUpdateManifest: 'npm' },
    pluginUpdates: {
      npmPackageView,
      // 注入宿主管理器结论：探测是异步的，首请求可能还没 settle；不能靠环境变量
      // DSH_PROFILE 等让测试在开发机上碰巧变绿（CI 未设置 DSH_* 时必红）。
      hostCapabilities: { managerAvailable: true, updatable: true, state: 'ready', channel: 'host-manager', hmrAvailable: false, hmrReason: '', managerReason: '', installedVersion: '', packageName: PLUGIN_PACKAGE },
      capabilities: () => ({ canSelfUpdate: true, updateChannel: 'host-manager' }),
      schedule: (fn) => { jobs.push(fn); },
      runHostUpdate: async () => ({ ok: true }),
    },
  });
  try {
    // 模拟「监督器在宿主重启之后才写入终态」：apply 启动时事务还没终态，
    // 之后才结算；下一次自更新必须按终态结算掉这把已结束的锁。
    const leftover = acquireMutationLock({
      profileDir, action: 'update', name: PLUGIN_PACKAGE, opId: settledOpId,
      scope: 'self-update-supervisor', identity: { pid: 666_667, start: '6' },
    });
    assert.equal(leftover.ok, true);
    const accepted = await stable(() => request(h.route, '/m/api/plugin-update', { method: 'POST', body: { opId: 'self-update-after-settle' } }));
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.action, 'accepted');
    assert.equal(jobs.length, 1);
    await jobs[0]();
    await waitFor(() => readMutationLock({ profileDir }) === null, '自更新结束释放锁');
  } finally { h.dispose(); rmSync(pluginMutationLockPath(profileDir), { force: true }); }
});

// ── 9. 控制器提前返回/交接失败不得泄漏互斥锁（纯控制器层） ──────────────
const CONTROLLER_DOCS = new Map([
  ['pkg', { 'dist-tags': { latest: '2.0.0', app: '2.0.0-app' } }],
  ['pkg@2.0.0', { version: '2.0.0', dist: { integrity: `sha512-${Buffer.from('p').toString('base64')}` },
    optionalDependencies: { 'pkg-app': 'npm:pkg@2.0.0-app' } }],
  ['pkg@2.0.0-app', { version: '2.0.0-app', appVersion: '2.0.0+47', dist: { integrity: `sha512-${Buffer.from('c').toString('base64')}` } }],
]);

function controllerHarness({ homeDir, profileDir, updateChannel = 'host-manager', overrides = {} }) {
  process.env.HOME = homeDir;
  const gate = {
    acquire: (params) => acquireMutationLock({ ...params, profileDir }),
    release: (grant) => releaseMutationLock(grant),
    transfer: (grant, params) => transferMutationLock(grant, params),
    read: () => readMutationLock({ profileDir }),
  };
  return createPluginUpdateController({
    home: homeDir, configValue: 'npm', profileDir, packageName: 'pkg',
    npmPackageView: async (spec) => CONTROLLER_DOCS.get(spec) ?? null,
    capabilities: () => ({ canSelfUpdate: true, updateChannel }),
    localVersion: '1.0.0', localContentSha256: '', status: {}, log: () => {},
    schedule: () => {}, mutationGate: gate,
    ...overrides,
  });
}

test('控制器提前返回不泄漏锁：持久化失败/更新锁被占/交接失败都回到无锁，并可被下一次请求重试', async () => {
  // 1) 持久化失败（宿主管理器通道）
  {
    const homeDir = tempHome('leak-persist');
    const profileDir = tempProfile('leak-persist', homeDir);
    const controller = controllerHarness({ homeDir, profileDir, overrides: { persist: () => { throw new Error('disk full'); } } });
    const result = await stable(() => controller.submit({ opId: 'persist-fail' }));
    assert.equal(result.status, 500, JSON.stringify(result.body));
    assert.equal(readMutationLock({ profileDir }), null, '持久化失败不得留下互斥锁');
  }
  // 2) 更新事务锁被别的进程占着（宿主管理器通道）
  {
    const homeDir = tempHome('leak-update-lock');
    const profileDir = tempProfile('leak-update-lock', homeDir);
    mkdirSync(updateLockPath(homeDir), { recursive: true });
    writeFileSync(join(updateLockPath(homeDir), 'holder.json'), JSON.stringify({ opId: 'other', pid: process.pid, generation: 'x' }));
    const controller = controllerHarness({ homeDir, profileDir });
    const result = await stable(() => controller.submit({ opId: 'update-lock-busy' }));
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(readMutationLock({ profileDir }), null, '更新事务锁冲突不得留下互斥锁');
    rmSync(updateLockPath(homeDir), { recursive: true, force: true });
  }
  // 3) 重启通道交接监督器失败：放弃本次升级，不留锁、不排 worker
  {
    const homeDir = tempHome('leak-handoff');
    const profileDir = tempProfile('leak-handoff', homeDir);
    const scheduled = [];
    const gate = {
      acquire: (params) => acquireMutationLock({ ...params, profileDir }),
      release: (grant) => releaseMutationLock(grant),
      transfer: () => ({ ok: false, error: MUTATION_LOCK_UNKNOWN }),
      read: () => readMutationLock({ profileDir }),
    };
    const controller = createPluginUpdateController({
      home: homeDir, configValue: 'npm', profileDir, packageName: 'pkg',
      npmPackageView: async (spec) => CONTROLLER_DOCS.get(spec) ?? null,
      capabilities: () => ({ canSelfUpdate: true, updateChannel: 'restart' }),
      localVersion: '1.0.0', localContentSha256: '', status: {}, log: () => {},
      schedule: (fn) => { scheduled.push(fn); }, mutationGate: gate,
    });
    const result = await stable(() => controller.submit({ opId: 'handoff-fail' }));
    assert.equal(result.status, 503, JSON.stringify(result.body));
    assert.equal(result.body.error, 'lock-handoff-failed');
    assert.equal(scheduled.length, 0, '交接失败不得启动没有互斥锁的写事务');
    assert.equal(readMutationLock({ profileDir }), null, '交接失败不得留下互斥锁');
    const tx = readTransaction(transactionFile(homeDir));
    assert.ok(tx, '交接失败必须留下可核对的事务记录');
    assert.ok(!['settled', 'rolled-back'].includes(tx.phase), '交接失败不得被表述为成功或已回滚');
    const holder = readLock(updateLockPath(homeDir));
    if (holder) releaseLock(updateLockPath(homeDir), holder, { stateFile: transactionFile(homeDir) });
  }
});

test('自更新 admission 三类错误语义不混：busy 409 / unknown 409+recovery / 锁不可读 503 且不排 worker', async () => {
  // 1) busy：锁属于当前宿主进程，确有操作在进行
  {
    const homeDir = tempHome('self-busy');
    const profileDir = tempProfile('self-busy', homeDir);
    const scheduled = [];
    const held = acquireMutationLock({ profileDir, action: 'install', name: 'plugin-a', opId: 'mgmt-busy' });
    assert.equal(held.ok, true);
    const controller = controllerHarness({ homeDir, profileDir, overrides: { schedule: (fn) => { scheduled.push(fn); } } });
    const result = await stable(() => controller.submit({ opId: 'self-busy' }));
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.error, MUTATION_LOCK_BUSY);
    assert.equal(result.body.operation.opId, 'mgmt-busy');
    assert.equal(result.body.operation.action, 'install');
    assert.equal(result.body.recovery, null);
    assert.equal(scheduled.length, 0, 'busy 时不得排 worker');
    assert.equal(releaseMutationLock(held).ok, true);
  }
  // 2) unknown：另一宿主进程遗留的记录，结果未知 + 人工恢复步骤
  {
    const homeDir = tempHome('self-unknown');
    const profileDir = tempProfile('self-unknown', homeDir);
    const scheduled = [];
    const foreign = acquireMutationLock({
      profileDir, action: 'update', name: 'self', opId: 'old-host',
      identity: { pid: 991_001, start: '3' },
    });
    assert.equal(foreign.ok, true);
    const controller = controllerHarness({ homeDir, profileDir, overrides: { schedule: (fn) => { scheduled.push(fn); } } });
    const result = await stable(() => controller.submit({ opId: 'self-unknown' }));
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.error, MUTATION_LOCK_UNKNOWN);
    assert.equal(result.body.operation.state, 'unknown-after-restart');
    assert.equal(result.body.operation.sameHost, false);
    assert.equal(result.body.recovery.state, 'manual-verification-required');
    assert.equal(result.body.recovery.automaticRecovery, false);
    assert.equal(scheduled.length, 0, 'unknown 时不得排 worker');
    rmSync(pluginMutationLockPath(profileDir), { force: true });
  }
  // 3) 不可读/不可发布：503，不声称有操作、不排 worker
  {
    const homeDir = tempHome('self-unreadable');
    const profileDir = tempProfile('self-unreadable', homeDir);
    const scheduled = [];
    writeFileSync(pluginMutationLockPath(profileDir), '');
    const controller = controllerHarness({ homeDir, profileDir, overrides: { schedule: (fn) => { scheduled.push(fn); } } });
    const result = await stable(() => controller.submit({ opId: 'self-unreadable' }));
    assert.equal(result.status, 503, JSON.stringify(result.body));
    assert.equal(result.body.error, 'plugin-mutation-lock-unavailable');
    assert.equal(result.body.operation ?? null, null);
    assert.equal(result.body.lock ?? null, null);
    assert.equal(result.body.recovery ?? null, null);
    assert.doesNotMatch(result.body.message ?? '', /已有插件/);
    assert.equal(scheduled.length, 0, '锁不可读不得排 worker');
    rmSync(pluginMutationLockPath(profileDir), { force: true });
  }
});

// ── 10. 通讯层 409 不能被后台异步 catch 改写成 host-exception ────────────
test('409 稳定且不能被后台异步 catch 改写：冲突响应体不含 outcomeUnknown，op 快照也不出现幽灵记录', async () => {
  const homeDir = tempHome('stable-409');
  const profileDir = tempProfile('stable-409', homeDir);
  let releaseInstall;
  const installGate = new Promise((resolve) => { releaseInstall = resolve; });
  const { manager, calls } = fakeManager({
    bundles: () => [catalog('dsh-a'), bundle('dsh-up', { update: 'registry' })],
    gates: { install: () => installGate },
  });
  const h = harness({ homeDir, profileDir, manager });
  try {
    const first = await request(h.route, '/m/api/plugin-inventory/install', { method: 'POST', body: { name: 'dsh-a' } });
    assert.equal(first.status, 200);
    const conflict = await request(h.route, '/m/api/plugin-inventory/update', { method: 'POST', body: { name: 'dsh-up', version: '2.0.0' } });
    // 冲突响应是终态事实：没有 outcomeUnknown、没有 host-exception，只有持有者是谁。
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, MUTATION_LOCK_BUSY);
    assert.equal(conflict.body.lock.outcomeUnknown, undefined);
    assert.equal(conflict.body.operation.opId, first.body.operation.opId);
    // 被拒的请求不登记操作：进度快照里只有真正在跑的那一条。
    releaseInstall();
    await waitFor(() => readMutationLock({ profileDir }) === null, '安装结束释放锁');
    const list = await request(h.route, `/m/api/plugin-inventory/op?opId=${first.body.operation.opId}`);
    assert.equal(list.body.operation.status, 'succeeded');
    assert.equal(list.body.operation.outcomeUnknown, false);
    assert.equal(calls.update.length, 0);
    const retry = await request(h.route, '/m/api/plugin-inventory/update', { method: 'POST', body: { name: 'dsh-up', version: '2.0.0' } });
    assert.equal(retry.status, 200);
    assert.equal(calls.update.length, 1);
    await waitFor(() => readMutationLock({ profileDir }) === null, '重试结束释放锁');
  } finally { releaseInstall?.(); h.dispose(); }
});

test('本进程已结束操作的遗留锁（删锁失败）：下一次请求定点回收，不会永久 busy', async () => {
  const homeDir = tempHome('stale-in-process');
  const profileDir = tempProfile('stale-in-process', homeDir);
  const { manager, calls } = fakeManager({ bundles: () => [catalog('dsh-a'), bundle('dsh-rm', { removable: true })] });
  const h = harness({ homeDir, profileDir, manager });
  try {
    const first = await request(h.route, '/m/api/plugin-inventory/install', { method: 'POST', body: { name: 'dsh-a' } });
    assert.equal(first.status, 200);
    const finishedOpId = first.body.operation.opId;
    await waitFor(() => readMutationLock({ profileDir }) === null, '正常释放');
    // 模拟「宿主写入已 settle、但删锁失败」：同一宿主进程重新占一份同 opId 的锁记录。
    const leftover = acquireMutationLock({ profileDir, action: 'install', name: 'dsh-a', opId: finishedOpId });
    assert.equal(leftover.ok, true);
    assert.equal(readMutationLock({ profileDir })?.lock.opId, finishedOpId);
    const next = await request(h.route, '/m/api/plugin-inventory/uninstall', { method: 'POST', body: { name: 'dsh-rm' } });
    assert.equal(next.status, 200, '已结束操作的遗留锁必须被定点回收，而不是永久 409');
    assert.ok(h.logs.some((line) => /已回收本进程内已结束操作的遗留插件锁/.test(line)));
    assert.deepEqual(calls.remove, ['dsh-rm']);
    await waitFor(() => readMutationLock({ profileDir }) === null, '重试结束释放锁');
  } finally { h.dispose(); }
});

test('查询端点：没有锁时 lock 为 null，且不伪造恢复步骤', async () => {
  const homeDir = tempHome('no-lock');
  const profileDir = tempProfile('no-lock', homeDir);
  const h = harness({ homeDir, profileDir, manager: fakeManager({ bundles: () => [] }).manager });
  try {
    const view = await request(h.route, '/m/api/plugin-inventory/mutation');
    assert.equal(view.status, 200);
    assert.equal(view.body.lock, null);
    assert.equal(view.body.recovery, null);
    assert.equal(inspectMutationLock({ profileDir }).recovery, null);
  } finally { h.dispose(); }
});
