// #183：安装/升级/卸载的跨手机原子互斥与未知结果门闩。
//
// 同一台电脑上所有手机请求都进入同一个 DSH 宿主进程的 /m/api 路由；同一
// profile 的 package.json 是宿主 pluginManager 自身写锁使用的稳定 inode。
// 本模块在其旁边用 open(..., wx) 原子占有 `.mobile-mutation.lock`，竞争者在
// 最后一次预检之后立即得到稳定 409（与操作种类/插件名无关），并可查询到
// 当前持有者的进度。HTTP 断线不释放；只有持有该 lease 的宿主进程在写事务
// settle 后释放。
//
// **掉电/重启后不猜结果**：遗留记录只按「进程身份」区分两种语义——
//   - 同一宿主进程（pid + /proc starttime 都相同）：操作仍在进行，409 busy；
//   - 不是同一进程：结果未知，fail-closed，绝不表述成成功或已回滚。
// 未知态的唯一自动出口是**有权威证据**的结算：手机自更新把 lease 交给外部
// 监督器后，事务文件里的终态（settled/rolled-back/failed，见 ADR 0019）由
// `reconcileMutationLock` 读出来，只有「记录 opId == 事务 opId 且事务已终态」
// 才允许移除遗留锁；其余情况必须由电脑端人工核对后删除锁文件（见
// `inspectMutationLock` 的 recovery 步骤），插件不会凭 PID/超时自动解锁。

import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export const MUTATION_LOCK_BUSY = 'plugin-mutation-busy';
export const MUTATION_LOCK_UNKNOWN = 'plugin-mutation-result-unknown';
export const MUTATION_LOCK_UNAVAILABLE = 'plugin-mutation-lock-unavailable';
const LOCK_SUFFIX = '.mobile-mutation.lock';
const SAFE_NAME = /^[A-Za-z0-9._/@:-]{1,200}$/;
const ACTIONS = new Set(['install', 'update', 'uninstall']);

function safe(value, max = 200) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length <= max ? text : '';
}

function safeName(value) {
  const text = safe(value);
  return SAFE_NAME.test(text) ? text : '';
}

function safeAction(value) {
  const text = safe(value, 40).toLowerCase();
  return ACTIONS.has(text) ? text : 'unknown';
}

/**
 * 宿主进程身份：pid + `/proc/<pid>/stat` 的 starttime。
 *
 * 为什么不用模块加载时间：插件热重载会在**同一进程**里重新求值模块级常量，
 * 按加载时间判定会把「本进程仍在进行的操作」误判成「重启遗留」。starttime
 * 在同一进程内恒定、进程重启后必变，正是需要的语义。读不到 procfs 时留空，
 * 退化为只看 pid（并在记录里标注 `hostStartKnown:false`）。
 */
export function mutationHostIdentity(pid = process.pid) {
  let start = '';
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    start = String(text.slice(text.lastIndexOf(')') + 2).split(' ')[19] ?? '');
  } catch { start = ''; }
  return { pid, start: start === 'undefined' ? '' : start };
}

const HOST_IDENTITY = mutationHostIdentity();

export function pluginMutationLockPath(profileDir) {
  if (typeof profileDir !== 'string' || profileDir.trim() === '') return '';
  return join(profileDir, `package.json${LOCK_SUFFIX}`);
}

function readRecord(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (!value || typeof value !== 'object' || typeof value.requestId !== 'string' || value.requestId === '') return null;
    return {
      requestId: value.requestId,
      opId: safe(value.opId, 200) || value.requestId,
      action: safeAction(value.action),
      name: safeName(value.name),
      scope: safe(value.scope, 40) || 'plugin-management',
      hostPid: Number.isSafeInteger(value.hostPid) ? value.hostPid : null,
      hostStart: typeof value.hostStart === 'string' ? value.hostStart : '',
      acquiredAt: Number.isSafeInteger(value.acquiredAt) ? value.acquiredAt : null,
      profileName: safeName(value.profileName),
    };
  } catch {
    return null;
  }
}

/** 记录是否由**当前进程**写入（pid 相同且 starttime 相同；两边都读不到 starttime 时只看 pid）。 */
export function sameHostProcess(record, identity = HOST_IDENTITY) {
  if (!record || record.hostPid !== identity.pid) return false;
  const recorded = typeof record.hostStart === 'string' ? record.hostStart : '';
  if (recorded === '' || identity.start === '') return true;
  return recorded === identity.start;
}

/** Public conflict view. A lock without matching process identity is always unknown. */
export function publicMutationConflict(record, path) {
  if (!record) return null;
  const sameHost = sameHostProcess(record);
  const actionText = record.action === 'install' ? '安装' : record.action === 'update' ? '升级' : record.action === 'uninstall' ? '卸载' : '操作';
  return {
    error: sameHost ? MUTATION_LOCK_BUSY : MUTATION_LOCK_UNKNOWN,
    lock: {
      state: sameHost ? 'running' : 'unknown-after-restart',
      action: record.action,
      name: record.name,
      opId: record.opId,
      requestId: record.requestId,
      scope: record.scope,
      acquiredAt: record.acquiredAt,
      profileName: record.profileName,
      sameHost,
    },
    message: sameHost
      ? `已有插件${actionText}正在进行，请查看当前进度并等待完成后重试`
      : '宿主进程已重启，上次插件操作的结果未知（不能视为成功，也不能视为已回滚）；'
        + '手机端无法自动恢复，请在电脑端按 recovery 步骤核对并移除遗留锁后再重试',
    lockPath: path,
  };
}

/**
 * Admit one mutation. Injection exists for unit tests; production always uses
 * the real exclusive-create open so the winner is decided atomically by the OS.
 */
export function acquireMutationLock({ profileDir, profileName = '', action, name = '', opId = '', scope = 'plugin-management', fs = null, identity = HOST_IDENTITY } = {}) {
  const path = pluginMutationLockPath(profileDir);
  if (!path) return { ok: false, error: 'profile-not-found' };
  const requestId = randomUUID();
  const record = {
    requestId,
    opId: safe(opId, 200) || requestId,
    action: safeAction(action),
    name: safeName(name),
    scope: safe(scope, 40) || 'plugin-management',
    hostPid: identity.pid,
    hostStart: identity.start,
    acquiredAt: Date.now(),
    profileName: safeName(profileName),
  };
  const encoded = JSON.stringify(record);
  try {
    if (fs?.openSync && fs?.closeSync && fs?.writeFileSync) {
      const fd = fs.openSync(path, 'wx', 0o600);
      try { fs.writeFileSync(fd, encoded); } finally { fs.closeSync(fd); }
    } else {
      const fd = openSync(path, 'wx', 0o600);
      try { writeFileSync(fd, encoded); } finally { closeSync(fd); }
    }
  } catch {
    const held = readRecord(path);
    return held ? { ok: false, ...publicMutationConflict(held, path) } : { ok: false, error: 'lock-unpublished', lockPath: path };
  }
  return { ok: true, path, record };
}

/**
 * Release only the exact lease this process acquired. A missing/changed record
 * is an unknown result and is never blindly removed.
 */
export function releaseMutationLock(grant, { fs = null } = {}) {
  if (!grant?.ok) return { ok: false, error: 'not-acquired' };
  const current = readRecord(grant.path);
  if (!current || current.requestId !== grant.record.requestId || !sameHostProcess(current, mutationHostIdentity())) {
    return { ok: false, error: MUTATION_LOCK_UNKNOWN, lockPath: grant.path };
  }
  try {
    (fs?.rmSync ?? rmSync)(grant.path, { force: true });
  } catch {
    return { ok: false, error: MUTATION_LOCK_UNKNOWN, lockPath: grant.path };
  }
  return { ok: true };
}

/** Mark a lease as deliberately handed to an external supervisor/restart path. */
export function transferMutationLock(grant, { opId = '', fs = null } = {}) {
  if (!grant?.ok) return { ok: false, error: 'not-acquired' };
  const current = readRecord(grant.path);
  if (!current || current.requestId !== grant.record.requestId || !sameHostProcess(current, mutationHostIdentity())) {
    return { ok: false, error: MUTATION_LOCK_UNKNOWN, lockPath: grant.path };
  }
  const next = { ...current, scope: 'self-update-supervisor', opId: safe(opId, 200) || current.opId };
  const temp = `${grant.path}.${randomUUID()}.tmp`;
  try {
    (fs?.writeFileSync ?? writeFileSync)(temp, JSON.stringify(next), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    (fs?.renameSync ?? renameSync)(temp, grant.path);
  } catch {
    try { (fs?.rmSync ?? rmSync)(temp, { force: true }); } catch { /* best effort */ }
    return { ok: false, error: MUTATION_LOCK_UNKNOWN, lockPath: grant.path };
  }
  return { ok: true, record: next };
}

/** Current conflict/progress view for conflict responses and the query endpoint. */
export function readMutationLock({ profileDir } = {}) {
  const path = pluginMutationLockPath(profileDir);
  if (!path) return null;
  return publicMutationConflict(readRecord(path), path);
}

/** Manual recovery steps for a leftover lock. They are deliberately operator-driven, never automatic. */
export function mutationRecoverySteps(path) {
  return {
    state: 'manual-verification-required',
    automaticRecovery: false,
    steps: [
      '在电脑端核对 profile 的 package.json / 依赖版本，确认上次操作是否已经生效',
      '核对 ~/.dsh/mobile-remote/plugin-update-transaction.json 的 phase 与 result（本接口返回的 transaction 字段是同一份事实）；restart-pending / installing / rolling-back 都不是终态',
      '确认没有仍在运行的安装、pnpm 或更新监督器进程（ps 查 pnpm/node 与本插件 pid），否则继续等待',
      `确认后由电脑端管理员删除遗留锁文件：rm -f ${path}`,
      '删除后刷新重试；这次删除只是放弃那把锁，不会被判定为成功，也不会被判定为已回滚',
    ],
    lockPath: path,
  };
}

/**
 * 把一次失败的 admission 归成**三类**，管理入口（install/update/uninstall）与手机自更新
 * 入口共用同一判断，避免两处漂移。三类语义不能混：
 *
 *  - `busy`：锁记录属于当前宿主进程 → **确有操作在进行**。409 `plugin-mutation-busy`，
 *    响应透出持有操作，可直接查进度。
 *  - `unknown`：锁记录不属于当前进程（宿主重启遗留）→ **结果未知**，既不能断言成功也不能
 *    断言已回滚。409 `plugin-mutation-result-unknown` + `recovery` 人工核查步骤。
 *  - `unavailable`：锁文件/记录**不可读或不可发布**（权限、写入故障、`open(wx)` 与写入之间
 *    的半写窗口等），或 profile 目录不可定位 → **不能断言有操作**。锁不可读一律 503
 *    `plugin-mutation-lock-unavailable`，不声称「已有插件操作正在进行」、不登记操作、
 *    不调用宿主；profile 缺失保持既有 409 `profile-not-found`。
 *
 * 调用方只消费返回值的 `status/code/message/conflict/recovery`，不要再各自猜错误码。
 */
export function mutationAdmissionFailure(grant) {
  if (grant?.ok) return null;
  if (grant?.error === MUTATION_LOCK_BUSY || grant?.error === MUTATION_LOCK_UNKNOWN) {
    const unknown = grant.error === MUTATION_LOCK_UNKNOWN;
    const message = grant.message ?? (unknown
      ? '上次插件操作结果未知，不能视为成功或已回滚'
      : '已有插件操作正在进行，请查看当前进度并等待完成后重试');
    return {
      kind: unknown ? 'unknown' : 'busy',
      status: 409,
      code: grant.error,
      message,
      conflict: { error: grant.error, message, lock: grant.lock ?? null, lockPath: grant.lockPath ?? '' },
      recovery: unknown && grant.lockPath ? mutationRecoverySteps(grant.lockPath) : null,
    };
  }
  if (grant?.error === 'profile-not-found') {
    return { kind: 'profile-not-found', status: 409, code: 'profile-not-found',
      message: '找不到插件 profile 目录，未开始任何操作', conflict: null, recovery: null };
  }
  return {
    kind: 'unavailable',
    status: 503,
    code: MUTATION_LOCK_UNAVAILABLE,
    message: '插件操作锁不可读或不可发布，未开始任何操作；请稍后重试，仍失败请检查电脑端 profile 目录权限',
    conflict: null,
    recovery: null,
  };
}

/** Explicit audit-facing view for manual recovery after a host restart. */
export function inspectMutationLock({ profileDir } = {}) {
  const path = pluginMutationLockPath(profileDir);
  if (!path) return { ok: false, error: 'profile-not-found' };
  const current = readMutationLock({ profileDir });
  return {
    ok: true,
    lock: current,
    recovery: current?.error === MUTATION_LOCK_UNKNOWN ? mutationRecoverySteps(path) : null,
  };
}

/**
 * Settle a leftover lock **only** on authoritative evidence supplied by the caller.
 *
 * 唯一调用方是插件本身：`isSettled(record)` 必须回答「这条记录对应的事务是否已
 * 写入终态」。返回 removed 记录用于审计；任何不确定都保持 fail-closed。
 */
export function reconcileMutationLock({ profileDir, isSettled } = {}) {
  const path = pluginMutationLockPath(profileDir);
  if (!path) return { ok: false, error: 'profile-not-found' };
  const current = readRecord(path);
  if (!current) return { ok: true, released: false, reason: 'no-lock' };
  let settled = false;
  try { settled = isSettled?.(current) === true; } catch { settled = false; }
  if (!settled) return { ok: true, released: false, reason: 'not-settled' };
  // 删除前重读并要求同一条记录：竞争者只能在文件不存在时以 wx 创建，因此不会
  // 出现「刚取下别人的锁」；记录已变就放弃，交给下一次调用重新判定。
  const again = readRecord(path);
  if (!again || again.requestId !== current.requestId) return { ok: true, released: false, reason: 'changed' };
  try {
    rmSync(path, { force: true });
  } catch {
    return { ok: false, error: MUTATION_LOCK_UNKNOWN, lockPath: path };
  }
  return { ok: true, released: true, record: current };
}

/**
 * In-process leftover reclaim: only for a lock whose opId the caller can prove
 * already finished in **this** process (e.g. the post-settle unlink failed).
 * Cross-process / unknown locks never take this path.
 */
export function releaseFinishedMutationLock({ profileDir, opId, isFinished } = {}) {
  const path = pluginMutationLockPath(profileDir);
  if (!path) return { ok: false, error: 'profile-not-found' };
  const current = readRecord(path);
  if (!current) return { ok: true, released: false, reason: 'no-lock' };
  // 只认本进程写入的记录：跨进程记录一律走「人工核对」或「事务终态结算」。
  if (!sameHostProcess(current)) return { ok: true, released: false, reason: 'foreign-host' };
  if (!opId || current.opId !== opId) return { ok: true, released: false, reason: 'op-mismatch' };
  let finished = false;
  try { finished = isFinished?.(current.opId) === true; } catch { finished = false; }
  if (!finished) return { ok: true, released: false, reason: 'still-running' };
  const again = readRecord(path);
  if (!again || again.requestId !== current.requestId) return { ok: true, released: false, reason: 'changed' };
  try {
    rmSync(path, { force: true });
  } catch {
    return { ok: false, error: MUTATION_LOCK_UNKNOWN, lockPath: path };
  }
  return { ok: true, released: true, record: current };
}
