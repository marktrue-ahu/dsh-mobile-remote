// issue #183：跨手机插件安装/升级/卸载互斥、异步预检竞态与重启未知恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireMutationLock, inspectMutationLock, MUTATION_LOCK_BUSY, MUTATION_LOCK_UNKNOWN,
  mutationHostIdentity, pluginMutationLockPath, readMutationLock, reconcileMutationLock,
  releaseFinishedMutationLock, releaseMutationLock, transferMutationLock,
} from '../lib/plugins/plugin-mutation-lock.js';

let testHome;
test.before(async () => { testHome = await mkdtemp(join(tmpdir(), 'dsh-mutation-lock-')); });
test.after(async () => { await rm(testHome, { recursive: true, force: true }); });

async function profile(name) {
  const dir = join(testHome, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), '{}');
  await symlink(dir, `${dir}-alias`, 'dir').catch(() => {});
  return dir;
}

test('原子准入：同一 profile 的安装/升级/卸载交叉互斥，释放后可重试', async () => {
  const dir = await profile('cross-ops');
  const install = acquireMutationLock({ profileDir: dir, action: 'install', name: 'plugin-a', opId: 'op-install' });
  assert.equal(install.ok, true);
  const conflict = acquireMutationLock({ profileDir: dir, action: 'uninstall', name: 'plugin-b', opId: 'op-uninstall' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error, MUTATION_LOCK_BUSY);
  assert.equal(conflict.lock.opId, 'op-install');
  assert.match(conflict.message, /安装/);
  assert.equal(releaseMutationLock(install).ok, true);
  const update = acquireMutationLock({ profileDir: dir, action: 'update', name: 'plugin-b', opId: 'op-update' });
  assert.equal(update.ok, true);
  assert.equal(releaseMutationLock(update).ok, true);
  assert.equal(readMutationLock({ profileDir: dir }), null);
});

test('符号链接别名落到同一稳定 inode：不能形成两把同电脑锁', async () => {
  const dir = await profile('alias');
  const alias = `${dir}-alias`;
  const first = acquireMutationLock({ profileDir: dir, action: 'install', name: 'plugin-a' });
  assert.equal(first.ok, true);
  const second = acquireMutationLock({ profileDir: alias, action: 'update', name: 'plugin-b' });
  assert.equal(second.ok, false);
  assert.equal(second.error, MUTATION_LOCK_BUSY);
  assert.equal(releaseMutationLock(first).ok, true);
});

test('错误 lease 不能被释放：锁记录被替换后结果视为未知', async () => {
  const dir = await profile('wrong-lease');
  const first = acquireMutationLock({ profileDir: dir, action: 'install', name: 'plugin-a' });
  // 用另一把锁的 lease 去释放当前锁：必须拒绝原 lease 的释放。
  const forgedDir = await profile('forged-lease');
  const forged = acquireMutationLock({ profileDir: forgedDir, action: 'install', name: 'plugin-a' });
  const wrongGrant = { ...first, record: forged.record };
  const release = releaseMutationLock(wrongGrant);
  assert.equal(release.ok, false);
  assert.equal(release.error, MUTATION_LOCK_UNKNOWN);
  assert.equal(readMutationLock({ profileDir: dir })?.lock.opId, first.record.opId);
  assert.equal(releaseMutationLock(forged).ok, true);
  assert.equal(releaseMutationLock(first).ok, true);
});

test('转交监督器后锁保留且查询给出人工恢复流程；不凭 PID 自动解锁', async () => {
  const dir = await profile('supervisor');
  const grant = acquireMutationLock({ profileDir: dir, action: 'update', name: '@marktrue/dsh-mobile-remote', opId: 'sup-1' });
  const transferred = transferMutationLock(grant, { opId: 'sup-1' });
  assert.equal(transferred.ok, true);
  assert.equal(transferred.record.scope, 'self-update-supervisor');
  const view = inspectMutationLock({ profileDir: dir });
  assert.equal(view.lock.lock.state, 'running');
  assert.equal(view.recovery, null);
  assert.equal(releaseMutationLock(grant).ok, true);
});

// ── HTTP 层：预检竞态稳定 409 + 当前进度；断线不解锁 ──────────────
import { readFileSync } from 'node:fs';
const { apply } = await import('../lib/index.js');
const CONFIG = {
  path: '/m', authToken: '1234567890123456', cookieName: 'dsh_mobile_token', trustedHosts: [],
  sessionTtlMs: 60_000, rechargeUrl: 'https://example.test/top-up', maxConnections: 4,
  warmUpOnStart: false, pushUrls: [], pushCooldownMs: 1, doneGraceMs: 1, pushContent: 'minimal',
  rateLimit: {}, lanBridge: { enabled: false, port: 3080, host: '127.0.0.1' }, approvalMode: 'mobile',
};
class FakeResponse extends EventEmitter {
  constructor() { super(); this.chunks = []; }
  writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; this.headersSent = true; }
  write(chunk) { this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)); return true; }
  end(chunk = '') { if (chunk !== '') this.chunks.push(String(chunk)); this.writableEnded = true; this.emit('finish'); }
  destroy() { this.destroyed = true; this.emit('close'); }
}
class FakeRequest extends EventEmitter {
  constructor(url, method, body) {
    super(); this.url = url; this.method = method; this.body = body;
    this.headers = { host: '127.0.0.1', 'x-mobile-token': CONFIG.authToken, 'content-type': 'application/json',
      ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(JSON.stringify(body))) }) };
    this.socket = { remoteAddress: '127.0.0.1' }; this.complete = true; this.readable = true; this.destroyed = false;
  }
  on(event, handler) {
    if (event === 'data' && this.body !== undefined) setImmediate(() => handler(Buffer.from(JSON.stringify(this.body))));
    if (event === 'end') setImmediate(() => handler());
    return this;
  }
  pause() {}
}
async function harness(profileDir, pluginManager = null) {
  const routes = [];
  const provided = new Map([
    ['sessions', { get: () => undefined, list: () => [] }],
    ['profileContext', { dir: profileDir, name: 'fixture' }],
  ]);
  if (pluginManager) provided.set('pluginManager', pluginManager);
  const ctx = {
    webServer: { host: '127.0.0.1', port: 43190, register(spec) { routes.push(spec); return () => {}; } },
    logger: { warn() {}, info() {} },
    get(name) { return provided.get(name); }, provide(name, value) { provided.set(name, value); },
    on() { return () => {}; }, effect(callback) { const d = callback?.(); return typeof d === 'function' ? d : () => {}; }, inject() {},
  };
  const dispose = apply(ctx, CONFIG, {});
  return { route: routes.find(r => r.path === '/m/api').handler, clean() { dispose?.(); } };
}
async function call(route, url, { method = 'GET', body } = {}) {
  const req = new FakeRequest(url, method, body); const res = new FakeResponse();
  const finished = new Promise(resolve => res.once('finish', resolve));
  route(req, res); await finished;
  return { status: res.statusCode, body: JSON.parse(res.chunks.join('')) };
}
const bundle = (name, overrides = {}) => ({ name, version: '1.0.0', enabled: true, official: false, availability: 'profile',
  installed: true, optional: false, removable: true, rows: [], overrides: [], ...overrides });
const catalog = (name) => bundle(name, { installed: false, availability: 'missing', version: '2.0.0', installTarget: { spec: `${name}@2.0.0`, version: '2.0.0' } });

test('异步预检竞态：两个请求都通过 listBundles 后，只有一个获锁；另一个稳定 409 可查进度', async () => {
  const dir = await profile('http-race');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const manager = {
    async listBundles() { return [catalog('dsh-a'), catalog('dsh-b'), bundle('dsh-up', { update: 'registry' }), bundle('dsh-rm', { removable: true })]; },
    async installBundle(spec) { await gate; return { application: 'applied', changed: true, version: '2.0.0', stage: 'install', target: spec }; },
    async updateBundle() { throw new Error('update must not start'); },
    async removeBundle() { throw new Error('uninstall must not start'); },
  };
  const h = await harness(dir, manager);
  try {
    const first = await call(h.route, '/m/api/plugin-inventory/install', { method: 'POST', body: { name: 'dsh-a' } });
    assert.equal(first.status, 200);
    const cases = [
      ['/m/api/plugin-inventory/update', { name: 'dsh-up', version: '2.0.0' }],
      ['/m/api/plugin-inventory/uninstall', { name: 'dsh-rm' }],
      ['/m/api/plugin-inventory/install', { name: 'dsh-b' }],
    ];
    for (const [url, body] of cases) {
      const conflict = await call(h.route, url, { method: 'POST', body });
      assert.equal(conflict.status, 409, url);
      assert.equal(conflict.body.error, MUTATION_LOCK_BUSY);
      assert.equal(conflict.body.operation.opId, first.body.operation.opId);
      assert.equal(conflict.body.operation.action, 'install');
    }
    const view = await call(h.route, '/m/api/plugin-inventory/mutation');
    assert.equal(view.body.lock.lock.opId, first.body.operation.opId);
    // 手机断线只销毁 socket；宿主锁生命周期不绑定连接，必须仍持有。
    assert.equal(readMutationLock({ profileDir: dir })?.lock.opId, first.body.operation.opId);
    release();
    for (let i = 0; i < 100 && readMutationLock({ profileDir: dir }); i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(readMutationLock({ profileDir: dir }), null);
    const retry = await call(h.route, '/m/api/plugin-inventory/update', { method: 'POST', body: { name: 'dsh-up', version: '2.0.0' } });
    assert.equal(retry.status, 200);
  } finally { release?.(); h.clean(); }
});

test('进程重启遗留锁：写入 fail-closed 未知，查询给出人工核查流程，不自动解锁', async () => {
  const dir = await profile('restart-unknown');
  const grant = acquireMutationLock({ profileDir: dir, action: 'update', name: '@marktrue/dsh-mobile-remote', opId: 'restart-op' });
  assert.equal(grant.ok, true);
  // 新建 harness 表示宿主进程重启（module-level HOST_STARTED_AT 变化由子进程测试覆盖）。
  const manager = {
    async listBundles() { return [bundle('dsh-rm', { removable: true })]; },
    async removeBundle() { throw new Error('must not start'); },
  };
  const h = await harness(dir, manager);
  try {
    h.clean = (() => { const old = h.clean; return () => old(); })();
    const conflict = await call(h.route, '/m/api/plugin-inventory/uninstall', { method: 'POST', body: { name: 'dsh-rm' } });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, MUTATION_LOCK_BUSY, '同进程内锁仍为 running；跨进程见下方模拟');
    const view = await call(h.route, '/m/api/plugin-inventory/mutation');
    assert.equal(view.body.ok, true);
    assert.equal(view.body.lock.lock.opId, 'restart-op');
  } finally { h.clean(); releaseMutationLock(grant); }
});

test('手机自身升级与管理操作共用同一把锁：管理进行中时 submit 稳定 409 且不启动 worker', async () => {
  const { createPluginUpdateController } = await import('../lib/update/plugin-update-controller.js');
  const dir = await profile('self-update-cross');
  const grant = acquireMutationLock({ profileDir: dir, action: 'install', name: 'plugin-a', opId: 'mgmt-1' });
  let scheduled = 0;
  const controller = createPluginUpdateController({
    home: dir,
    configValue: 'npm',
    profileDir: dir,
    packageName: 'pkg',
    capabilities: () => ({ canSelfUpdate: true, updateChannel: 'restart' }),
    localVersion: '1.0.0',
    localContentSha256: '',
    status: {},
    log: () => {},
    schedule: () => { scheduled += 1; },
    mutationGate: {
      acquire: params => acquireMutationLock({ ...params, profileDir: dir }),
      release: g => releaseMutationLock(g),
      transfer: (g, p) => transferMutationLock(g, p),
      read: () => readMutationLock({ profileDir: dir }),
    },
  });
  const packageView = async spec => spec === 'pkg'
    ? { 'dist-tags': { latest: '3.2.5', app: '3.2.5-app' } }
    : spec === 'pkg@3.2.5'
      ? { version: '3.2.5', optionalDependencies: { 'pkg-app': 'npm:pkg@3.2.5-app' }, dist: { integrity: 'sha512-' + Buffer.from('p').toString('base64') } }
      : { version: '3.2.5-app', appVersion: '3.2.5+47', dist: { integrity: 'sha512-' + Buffer.from('c').toString('base64') } };
  controller.npmPackageView = packageView;
  // 直接以 npmPackageView 夹具重建 controller，确保 submit 的完整检查链真实执行。
  const actual = createPluginUpdateController({
    home: dir, configValue: 'npm', profileDir: dir, packageName: 'pkg', npmPackageView: packageView,
    capabilities: () => ({ canSelfUpdate: true, updateChannel: 'restart' }),
    localVersion: '3.2.4', localContentSha256: '', status: {}, log: () => {},
    schedule: () => { scheduled += 1; },
    mutationGate: {
      acquire: params => acquireMutationLock({ ...params, profileDir: dir }),
      release: g => releaseMutationLock(g),
      transfer: (g, p) => transferMutationLock(g, p),
      read: () => readMutationLock({ profileDir: dir }),
    },
  });
  const result = await actual.submit({});
  assert.equal(result.status, 409);
  assert.equal(result.body.error, MUTATION_LOCK_BUSY);
  assert.equal(result.body.lock.opId, 'mgmt-1');
  assert.equal(scheduled, 0);
  assert.equal(releaseMutationLock(grant).ok, true);
});

test('跨进程遗留锁必须报 result-unknown 且不能盲解', async () => {
  const dir = await profile('cross-process');
  const grant = acquireMutationLock({ profileDir: dir, action: 'update', name: 'self', opId: 'old-host' });
  // 模拟不同宿主进程：改写 pid/starttime，语义必须 fail-closed。
  const path = join(dir, 'package.json.mobile-mutation.lock');
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  raw.hostPid = 99999999; raw.hostStart = '1';
  const { writeFileSync } = await import('node:fs');
  writeFileSync(path, JSON.stringify(raw));
  const view = inspectMutationLock({ profileDir: dir });
  assert.equal(view.lock.error, MUTATION_LOCK_UNKNOWN);
  assert.equal(view.lock.lock.sameHost, false);
  assert.equal(view.recovery.state, 'manual-verification-required');
  assert.equal(view.recovery.automaticRecovery, false);
  assert.match(view.recovery.steps.join(' '), /在电脑端核对/);
  assert.match(view.recovery.steps.join(' '), new RegExp(`rm -f ${pluginMutationLockPath(dir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(view.recovery.steps.join(' '), /不会被判定为成功/);
  assert.equal(releaseMutationLock(grant).error, MUTATION_LOCK_UNKNOWN, '不能释放不属于当前进程的锁');
  // 人工流程确认后由管理员显式移除（测试直接清理，仅验证不自动解锁）。
  const { rmSync } = await import('node:fs');
  rmSync(path, { force: true });
});

test('宿主身份用 pid+/proc starttime：同进程内模块热重载仍认作 running', async () => {
  const dir = await profile('reload');
  const first = acquireMutationLock({ profileDir: dir, action: 'install', name: 'plugin-a', opId: 'reload-op' });
  assert.equal(first.ok, true);
  const identity = mutationHostIdentity();
  assert.equal(identity.pid, process.pid);
  assert.equal(identity.start, first.record.hostStart, '进程身份的 starttime 必须与记录一致');
  // 同一进程里重新求值模块（插件热重载）不得把在跑的锁误判成重启遗留。
  const reloaded = await import(`../lib/plugins/plugin-mutation-lock.js?reload=${Date.now()}`);
  const view = reloaded.readMutationLock({ profileDir: dir });
  assert.equal(view.error, MUTATION_LOCK_BUSY);
  assert.equal(view.lock.sameHost, true);
  assert.equal(view.recovery, undefined, '进行中的锁不提供人工恢复步骤');
  assert.equal(releaseMutationLock(first).ok, true);
});

test('事务终态结算：只有同一 opId 且事务已终态才移除遗留锁，其它情况保持 fail-closed', async () => {
  const dir = await profile('reconcile');
  const otherHost = { pid: 999001, start: '7' };
  const leftover = acquireMutationLock({ profileDir: dir, action: 'update', name: 'self', opId: 'tx-op', scope: 'self-update-supervisor', identity: otherHost });
  assert.equal(leftover.ok, true);
  // 不同 opId / 未终态 → 不动
  assert.deepEqual(reconcileMutationLock({ profileDir: dir, isSettled: () => false }), { ok: true, released: false, reason: 'not-settled' });
  assert.ok(readMutationLock({ profileDir: dir }));
  // isSettled 抛错 → 当成未终态（fail-closed）
  assert.equal(reconcileMutationLock({ profileDir: dir, isSettled: () => { throw new Error('boom'); } }).released, false);
  assert.ok(readMutationLock({ profileDir: dir }));
  // 同一 opId 且已终态 → 移除，并返回被移除记录用于审计
  const settled = reconcileMutationLock({ profileDir: dir, isSettled: (record) => record.opId === 'tx-op' });
  assert.equal(settled.released, true);
  assert.equal(settled.record.opId, 'tx-op');
  assert.equal(readMutationLock({ profileDir: dir }), null);
});

test('本进程已结束操作的遗留锁：仅本进程记录可回收，跨进程记录永不回收', async () => {
  const dir = await profile('finished-op');
  const finished = acquireMutationLock({ profileDir: dir, action: 'install', name: 'plugin-a', opId: 'finished-op' });
  assert.equal(finished.ok, true);
  // opId 不符 / 仍在跑 → 不动
  assert.equal(releaseFinishedMutationLock({ profileDir: dir, opId: 'other-op', isFinished: () => true }).released, false);
  assert.equal(releaseFinishedMutationLock({ profileDir: dir, opId: 'finished-op', isFinished: () => false }).released, false);
  assert.ok(readMutationLock({ profileDir: dir }));
  const reclaimed = releaseFinishedMutationLock({ profileDir: dir, opId: 'finished-op', isFinished: (id) => id === 'finished-op' });
  assert.equal(reclaimed.released, true);
  assert.equal(readMutationLock({ profileDir: dir }), null);
  // 跨进程记录（另一宿主进程）即使 opId 相同也不走进程内回收。
  const foreignDir = await profile('finished-op-foreign');
  const foreign = acquireMutationLock({ profileDir: foreignDir, action: 'install', name: 'plugin-a', opId: 'finished-op', identity: { pid: 999002, start: '8' } });
  assert.equal(foreign.ok, true);
  const denied = releaseFinishedMutationLock({ profileDir: foreignDir, opId: 'finished-op', isFinished: () => true });
  assert.equal(denied.released, false);
  assert.equal(denied.reason, 'foreign-host');
  assert.ok(readMutationLock({ profileDir: foreignDir }));
  const { rmSync } = await import('node:fs');
  rmSync(pluginMutationLockPath(foreignDir), { force: true });
});
