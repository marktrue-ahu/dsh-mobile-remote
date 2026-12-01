// #183：安装/升级/卸载的跨手机原子互斥与未知结果门闩。
//
// 同一台电脑上所有手机请求都进入同一个 DSH 宿主进程的 /m/api 路由；同一
// profile 的 package.json 是宿主 pluginManager 自身写锁使用的稳定 inode。
// 本模块在其旁边用 open(..., wx) 原子占有 `.mobile-mutation.lock`，竞争者在
// 最后一次预检之后立即得到稳定 409（与操作种类/插件名无关），并可查询到
// 当前持有者的进度。HTTP 断线不释放；只有持有该 lease 的宿主进程在写事务
// settle 后释放。宿主重启后遗留文件不会被 PID 探测或超时清除，后续写入
// fail-closed，提示人工在电脑端确认，绝不谎称成功。

import { openSync, closeSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export const MUTATION_LOCK_BUSY = 'plugin-mutation-busy';
export const MUTATION_LOCK_UNKNOWN = 'plugin-mutation-result-unknown';
const HOST_STARTED_AT = Date.now();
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
      hostStartedAt: Number.isSafeInteger(value.hostStartedAt) ? value.hostStartedAt : null,
      acquiredAt: Number.isSafeInteger(value.acquiredAt) ? value.acquiredAt : null,
      profileName: safeName(value.profileName),
    };
  } catch {
    return null;
  }
}

/** Public conflict view. A lock without matching process identity is always unknown. */
export function publicMutationConflict(record, path) {
  if (!record) return null;
  const sameHost = record.hostPid === process.pid && record.hostStartedAt === HOST_STARTED_AT;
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
      : '宿主进程已重启，上次插件操作结果未知；请在电脑端确认后再重试',
    lockPath: path,
  };
}

/**
 * Admit one mutation. Injection exists for unit tests; production always uses
 * the real exclusive-create open so the winner is decided atomically by the OS.
 */
export function acquireMutationLock({ profileDir, profileName = '', action, name = '', opId = '', scope = 'plugin-management', fs = null } = {}) {
  const path = pluginMutationLockPath(profileDir);
  if (!path) return { ok: false, error: 'profile-not-found' };
  const requestId = randomUUID();
  const record = {
    requestId,
    opId: safe(opId, 200) || requestId,
    action: safeAction(action),
    name: safeName(name),
    scope: safe(scope, 40) || 'plugin-management',
    hostPid: process.pid,
    hostStartedAt: HOST_STARTED_AT,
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
  if (!current || current.requestId !== grant.record.requestId || current.hostPid !== process.pid
    || current.hostStartedAt !== grant.record.hostStartedAt) {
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
  if (!current || current.requestId !== grant.record.requestId || current.hostPid !== process.pid
    || current.hostStartedAt !== grant.record.hostStartedAt) {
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

/** Explicit audit-facing view for manual recovery after a host restart. */
export function inspectMutationLock({ profileDir } = {}) {
  const path = pluginMutationLockPath(profileDir);
  if (!path) return { ok: false, error: 'profile-not-found' };
  const current = readMutationLock({ profileDir });
  return { ok: true, lock: current, recovery: current?.error === MUTATION_LOCK_UNKNOWN ? {
    state: 'manual-verification-required',
    steps: [
      '在电脑端核对 profile 的 package.json/pnpm-lock.yaml 与已安装插件版本，确认上次操作是否已生效',
      '核对宿主日志或 /m/api/plugin-update/log 的事务终态；只有确认操作已 settled 才允许人工移除遗留锁',
      '确认无监督器/安装进程仍在运行后，由电脑端管理员删除锁文件并重试',
    ],
    lockPath: path,
  } : null };
}
