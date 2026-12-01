// Admission owns the durable transaction and its lease; the worker consumes exactly the accepted release.
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { acquireLock, newOperationId, readTransaction, releaseLock, serverOperationPath, finishOwnedTerminal,
  transactionFile, updateLockPath, validOperationId, writeOwnedTransaction, convergeStaleTransaction, workRoot } from './plugin-update-transaction.js';
import { checkForUpdate, prepareNpmArtifacts, runSelfUpdate, isTerminalPhase, resolvePluginUpdateSource, UPDATE_SOURCE_KIND } from './plugin-self-update.js';
import { createOperationLog } from './plugin-update-log.js';
import { MUTATION_LOCK_BUSY, MUTATION_LOCK_UNKNOWN } from './plugin-mutation-lock.js';
import { createUpdateCheckService } from './plugin-update-check.js';
import { HOST_MANAGER_NEXT_ACTION } from './host-manager-update.js';

/// 客户端可达视图：只改写属于**本机回环主机源**的 artifact 路由，外部发布源保持原样（F1）。
export function clientReleaseView(release, { clientOrigin = '', basePath = '/m', loopback = false } = {}) {
  if (!release || !clientOrigin || !loopback) return release;
  const mount = basePath === '/' || basePath === '' ? '/m' : String(basePath).replace(/\/$/, '');
  return {
    ...release,
    manifestUrl: `${clientOrigin}${mount}/api/update/manifest`,
    app: release.app ? { ...release.app, url: `${clientOrigin}${mount}/api/update/apk` } : release.app,
    plugin: { ...release.plugin, url: `${clientOrigin}${mount}/api/update/plugin` },
  };
}
function safeUpdateReason(reason) {
  const value = typeof reason === 'string' ? reason : '';
  return /^[a-z0-9][a-z0-9._-]{0,96}$/i.test(value) ? value : 'update-failed';
}
// issue #116：宿主错误码只透传**代码**（不透传 diagnostic 原文），动作只接受 5 个稳定枚举。
const HOST_NEXT_ACTIONS = new Set(Object.values(HOST_MANAGER_NEXT_ACTION));
function safeHostErrorCode(code) {
  const value = typeof code === 'string' ? code : '';
  return /^[a-z0-9][a-z0-9._-]{0,96}$/i.test(value) ? value : '';
}
function safeNextAction(action) {
  const value = typeof action === 'string' ? action : '';
  return HOST_NEXT_ACTIONS.has(value) ? value : '';
}

export function publicTransaction(tx, view = {}) {
  if (!tx) return null;
  const { opId, phase, targetVersion, targetContentSha256, targetAppVersion, rolledBack, attempts, result, startedAt, release } = tx;
  const publicResult = result ? {
    ok: !!result.ok,
    ...(result.reason ? { reason: safeUpdateReason(result.reason) } : {}),
    // issue #116：宿主拒绝时同时给出可执行动作；旧客户端忽略未知字段。
    ...(safeHostErrorCode(result.hostErrorCode) ? { hostErrorCode: safeHostErrorCode(result.hostErrorCode) } : {}),
    ...(safeNextAction(result.nextAction) ? { nextAction: safeNextAction(result.nextAction) } : {}),
    ...(result.at ? { at: result.at } : {}),
    ...(result.matched ? { matched: result.matched } : {}),
  } : null;
  return { opId, phase, targetVersion, targetContentSha256, targetAppVersion: targetAppVersion ?? null,
    rolledBack: !!rolledBack, attempts: attempts ?? 0, result: publicResult, startedAt,
    release: release ? clientReleaseView(release, view) : null };
}
export function createPluginUpdateController(options) {
  const { home = homedir(), configValue, profileDir, packageName = '', npmPackageView, capabilities, localVersion, localContentSha256,
    status, log = () => {}, fetchImpl = fetch, auth = {}, basePath = '/m', workerOptions = {},
    checkTimeoutMs = 12_000, checkSuccessTtlMs = 5 * 60 * 1000, checkFailureTtlMs = 30 * 1000,
    asyncCheckTtlMs = 10 * 60 * 1000,
    schedule = fn => setImmediate(fn), runSelfUpdate: runner = runSelfUpdate, prepareNpmArtifacts: prepareRunner = prepareNpmArtifacts,
    runHostUpdate: hostRunner, persist = writeOwnedTransaction, mutationGate = null } = options;
  // 只有调用方显式提供宿主更新执行器时才启用该通道（旧宿主/测试不提供即自动关闭）。
  const runHostUpdate = typeof hostRunner === 'function' ? hostRunner : null;
  const currentFile = transactionFile(home), lockPath = updateLockPath(home);
  const preparedUpdates = new Map();
  const preparedTtlMs = 30 * 60 * 1000;
  const safePreparedWorkRoot = resolve(workRoot(home));
  const removePreparedWorkDir = workDir => {
    if (!workDir || !existsSync(safePreparedWorkRoot)) return false;
    try {
      const rootReal = realpathSync(safePreparedWorkRoot);
      const targetReal = realpathSync(workDir);
      const rel = relative(rootReal, targetReal);
      if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
      rmSync(targetReal, { recursive: true, force: true });
      return true;
    } catch { return false; }
  };
  const cleanupPreparedUpdates = () => {
    const now = Date.now();
    for (const [key, entry] of preparedUpdates) {
      if (entry.expiresAt <= now) {
        clearTimeout(entry.expireTimer);
        removePreparedWorkDir(entry.workDir);
        preparedUpdates.delete(key);
      }
    }
    try {
      if (!existsSync(safePreparedWorkRoot)) return;
      const rootReal = realpathSync(safePreparedWorkRoot);
      const active = new Set([...preparedUpdates.values()].map(entry => resolve(entry.workDir)));
      const activeTransaction = readTransaction(currentFile);
      const activePreparedDir = activeTransaction && !isTerminalPhase(activeTransaction.phase) && activeTransaction.preparedId
        ? `prepare-${activeTransaction.preparedId}` : "";
      for (const item of readdirSync(rootReal, { withFileTypes: true })) {
        if (!item.isDirectory() || !item.name.startsWith('prepare-') || item.name === activePreparedDir) continue;
        const target = join(rootReal, item.name);
        if (active.has(resolve(target))) continue;
        if (now - statSync(target).mtimeMs > preparedTtlMs) removePreparedWorkDir(target);
      }
    } catch { /* cleanup is best-effort; never disrupt update checks */ }
  };
  cleanupPreparedUpdates();
  const localContentNow = () => (typeof localContentSha256 === 'function' ? localContentSha256() : localContentSha256);
  const checking = () => checkForUpdate({ configValue, packageName, npmCwd: profileDir, npmPackageView,
    localVersion: typeof localVersion === 'function' ? localVersion() : localVersion, localContentSha256: localContentNow(),
    capabilities: capabilities(), fetchImpl, auth });
  // issue #96：检查快照 + 有界异步任务（只读、内存、不持久化）。
  const checkService = createUpdateCheckService({
    checkFn: checking,
    cacheKey: () => `${configValue}|${typeof localVersion === 'function' ? localVersion() : localVersion}|${localContentSha256 ?? ''}`,
    checkTimeoutMs,
    successTtlMs: checkSuccessTtlMs,
    failureTtlMs: checkFailureTtlMs,
    taskTtlMs: asyncCheckTtlMs,
  });
  /// 手机视图：**只用于 HTTP 出口**，绝不写回内部事务（F1）。
  /// 内部 worker 必须继续用受信定位；当前 NPM 来源不会把 registry URL 投影给客户端。
  const clientView = clientOrigin => ({
    clientOrigin, basePath, loopback: resolvePluginUpdateSource(configValue).loopback === true,
  });
  async function prepare(body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || ('opId' in body && !validOperationId(body.opId))) {
      return { status: 400, body: { error: 'invalid-operation-id' } };
    }
    const source = resolvePluginUpdateSource(configValue);
    if (source.kind === UPDATE_SOURCE_KIND.OFF) return { status: 503, body: { error: 'update-source-off' } };
    if (source.kind === UPDATE_SOURCE_KIND.INVALID) return { status: 400, body: { error: 'update-source-invalid' } };
    if (!profileDir) return { status: 409, body: { error: 'profile-not-found' } };
    if (!capabilities().canSelfUpdate) return { status: 409, body: { error: 'restart-unsupported' } };
    const opId = body.opId ?? newOperationId();
    cleanupPreparedUpdates();
    const current = preparedUpdates.get(opId);
    if (current && current.expiresAt > Date.now()) return { status: 200, body: {
      ok: true, action: 'prepared', opId, prepareId: current.prepareId, candidate: current.candidate,
    } };
    const old = readTransaction(currentFile);
    if (old && !isTerminalPhase(old.phase)) return { status: 409, body: { error: 'update-busy', transaction: publicTransaction(old) } };
    const checked = await checkService.checkForSubmit(); Object.assign(status, checked, { hostErrorCode: '', nextAction: '' });
    if (checked.state !== 'update-available') return { status: 200, body: { ok: true, action: 'none', check: checked } };
    const candidate = checked.candidate;
    if (!candidate?.carrier?.legacyMetadataMissing) {
      return { status: 200, body: { ok: true, action: 'confirmation-required', opId, candidate, check: checked } };
    }
    const prepareId = newOperationId();
    const workDir = join(safePreparedWorkRoot, `prepare-${prepareId}`);
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    let artifacts;
    try {
      artifacts = await prepareRunner({ npmCandidate: candidate, packageName, profileDir, workDir });
      if (!artifacts?.ok || !artifacts.carrierAppVersion || !artifacts.pluginContentSha256) {
        removePreparedWorkDir(workDir);
        return { status: 502, body: { error: 'candidate-preparation-failed', reason: artifacts?.error ?? 'npm-preparation-incomplete' } };
      }
    } catch {
      removePreparedWorkDir(workDir);
      return { status: 502, body: { error: 'candidate-preparation-failed', reason: 'npm-preparation-failed' } };
    }
    const preparedCandidate = {
      ...candidate,
      plugin: { ...candidate.plugin, contentSha256: artifacts.pluginContentSha256 },
      carrier: { ...candidate.carrier, appVersion: artifacts.carrierAppVersion,
        pluginContentSha256: artifacts.pluginContentSha256, legacyMetadataMissing: false },
    };
    const preparedCheck = {
      ...checked,
      candidate: preparedCandidate,
      remote: { ...checked.remote, contentSha256: artifacts.pluginContentSha256,
        appVersion: artifacts.carrierAppVersion, legacyCarrierMetadata: false },
    };
    const entry = { prepareId, opId, candidate: preparedCandidate, artifacts, workDir, expiresAt: Date.now() + preparedTtlMs };
    entry.expireTimer = setTimeout(() => {
      const current = preparedUpdates.get(opId);
      if (current?.prepareId === prepareId) {
        removePreparedWorkDir(current.workDir);
        preparedUpdates.delete(opId);
      }
    }, preparedTtlMs);
    entry.expireTimer.unref?.();
    preparedUpdates.set(opId, entry);
    Object.assign(status, preparedCheck, { hostErrorCode: '', nextAction: '' });
    return { status: 200, body: { ok: true, action: 'prepared', opId, prepareId, candidate: preparedCandidate, check: preparedCheck } };
  }
  async function submit(body = {}, { clientOrigin = '' } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
      ('opId' in body && !validOperationId(body.opId))) return { status: 400, body: { error: 'invalid-operation-id' } };
    if ('targetVersion' in body && typeof body.targetVersion !== 'string') return { status: 400, body: { error: 'invalid-target-version' } };
    const source = resolvePluginUpdateSource(configValue);
    if (source.kind === UPDATE_SOURCE_KIND.OFF) return { status: 503, body: { error: 'update-source-off' } };
    if (source.kind === UPDATE_SOURCE_KIND.INVALID) return { status: 400, body: { error: 'update-source-invalid' } };
    if (!profileDir) return { status: 409, body: { error: 'profile-not-found' } };
    // `canSelfUpdate` 现在由**通道**决定（宿主管理器或重启通道只要有一条可用即为真），
    // 两条都不通才拒绝；原因码保留 `restart-unsupported` 以免旧 App 判断失效。
    if (!capabilities().canSelfUpdate) return { status: 409, body: { error: 'restart-unsupported' } };
    const view = clientView(clientOrigin);
    const old = readTransaction(currentFile);
    if (old && body.opId === old.opId) return { status: 200, body: { ok: true, action: 'accepted', opId: old.opId,
      transaction: publicTransaction(old, view), check: { ...status, release: clientReleaseView(status.release, view) } } };
    if (old && !isTerminalPhase(old.phase)) {
      // issue #110 P3：收敛时带上当前运行内容哈希，避免把已生效的旧 restart-pending 一律 failed。
      const convergence = convergeStaleTransaction({
        stateFile: currentFile,
        lockPath,
        localContentSha256: localContentNow() ?? '',
      });
      if (!['converged','settled','terminal'].includes(convergence.action)) return { status: 409, body: {
        error: convergence.action === 'recovery-required' ? 'recovery-required' : 'update-busy', transaction: publicTransaction(old, view) } };
    }
    let checked = await checkService.checkForSubmit(); Object.assign(status, checked, { hostErrorCode: '', nextAction: '' });
    // issue #96 review P2：检查本身不可用/超时时如实返回 503 check-unavailable，
    // 不得被 targetVersion 比对误判成 candidate-changed，也不无意义重查。
    if (checked.state === 'unavailable') {
      return { status: 503, body: {
        error: 'check-unavailable',
        reason: checked.reason ?? 'update-check-unavailable',
        check: checked,
      } };
    }
    // 只有成功检查且 targetVersion 与候选确实不同，才强制重查一次；仍不同才 409。
    if (typeof body.targetVersion === 'string') {
      const snapshotTarget = () => checked.release?.plugin ?? checked.candidate?.plugin;
      if (!snapshotTarget() || snapshotTarget()?.version !== body.targetVersion) {
        checked = await checkService.check({ force: true });
        Object.assign(status, checked, { hostErrorCode: '', nextAction: '' });
        if (checked.state === 'unavailable') {
          return { status: 503, body: {
            error: 'check-unavailable',
            reason: checked.reason ?? 'update-check-unavailable',
            check: checked,
          } };
        }
        if (!snapshotTarget() || snapshotTarget()?.version !== body.targetVersion) {
          return { status: 409, body: { error: 'candidate-changed', check: checked } };
        }
      }
    }
    // **内部 release 原样保留**（持久化与 worker 都用它）；只有响应体走手机视图。
    if (checked.state !== 'update-available') {
      return { status: 200, body: { ok: true, action: 'none', check: { ...checked, release: clientReleaseView(checked.release, view) } } };
    }
    const opId = body.opId ?? newOperationId();
    // #183：手机自身升级也属同一互斥集合。admission 必须在所有异步检查与候选校验之后、
    // 任何宿主写事务/监督器启动之前**同步**完成，冲突立即稳定 409。
    //
    // 释放责任：`mutationGrant` 只由三条路径释放——本函数的提前 return/throw、通道 worker
    // 的事务终态、以及交接监督器后的启动结算。任何提前返回都必须先 releaseMutation()，
    // 否则一把无人认领的锁会把所有手机的插件操作永久挡在 409（fail-closed 也不例外）。
    let mutationGrant = null;
    const releaseMutation = () => {
      const grant = mutationGrant;
      mutationGrant = null;
      if (!grant) return;
      try { mutationGate?.release?.(grant); } catch { /* 遗留锁由事务终态结算或人工恢复兜底 */ }
    };
    const admitMutation = () => {
      if (typeof mutationGate?.acquire !== 'function') return null;
      const grant = mutationGate.acquire({ action: 'update', name: packageName || 'self', opId });
      if (grant?.ok) { mutationGrant = grant; return null; }
      const conflict = grant?.error === MUTATION_LOCK_BUSY || grant?.error === MUTATION_LOCK_UNKNOWN
        ? grant : (mutationGate.read?.() ?? null);
      return { status: 409, body: {
        ok: false,
        error: conflict?.error ?? MUTATION_LOCK_BUSY,
        message: conflict?.message ?? '已有插件操作正在进行，请等待完成后重试',
        lock: conflict?.lock ?? null,
        operation: conflict?.lock ?? null,
        recovery: conflict?.error === MUTATION_LOCK_UNKNOWN ? (mutationGate.recovery?.() ?? null) : null,
      } };
    };
    // ── 通道分派：宿主原生管理器可用时走它（进程内更新，不重启） ──────────────
    // 这条路径与下面的「重启通道」互斥：同一时刻只有一个事务、同一把锁。
    if (typeof runHostUpdate === 'function' && capabilities().updateChannel === 'host-manager') {
      const hostTarget = checked.release?.plugin ?? checked.candidate?.plugin;
      if (!hostTarget?.version) return { status: 503, body: { error: 'update-candidate-incomplete' } };
      if (typeof body.targetVersion === 'string' && body.targetVersion !== hostTarget.version) {
        return { status: 409, body: { error: 'candidate-changed', check: checked } };
      }
      const conflict = admitMutation();
      if (conflict) return conflict;
      let lock;
      try {
        lock = acquireLock(lockPath, { opId, stateFile: currentFile });
      } catch (e) {
        releaseMutation();
        throw e;
      }
      if (!lock.ok) {
        releaseMutation();
        return { status: 409, body: { error: lock.error, transaction: publicTransaction(readTransaction(currentFile), view) } };
      }
      const lease = lock.lease, stateFile = serverOperationPath(home, lease.generation);
      let operationLog, tx;
      try {
        operationLog = createOperationLog({ home, generation: lease.generation,
          redactPaths: [home, profileDir, workerOptions.pluginRoot, workerOptions.installedRoot] });
        operationLog.setStage('host-manager', 'Host plugin manager update accepted');
        tx = persist(stateFile, { ...workerOptions, opId, phase: 'staging', startedAt: new Date().toISOString(),
          profileDir, release: checked.release ?? null, hostManager: true,
          manifestUrl: checked.release?.manifestUrl ?? '',
          targetVersion: hostTarget.version, targetContentSha256: hostTarget.contentSha256 ?? '',
          targetAppVersion: checked.release?.app?.version ?? null,
          currentFile, lockPath, lease, attempts: 0 }, { lockPath, lease, currentFile });
      } catch {
        releaseLock(lockPath, lease, { stateFile: currentFile });
        releaseMutation();
        operationLog?.setStage('failed', 'Could not persist host manager admission state.');
        operationLog?.flush();
        log('host manager update admission state write failed');
        return { status: 500, body: { error: 'update-state-write-failed' } };
      }
      schedule(async () => {
        try {
          const run = await runHostUpdate({ opId, targetVersion: hostTarget.version,
            installedVersion: typeof localVersion === 'function' ? localVersion() : localVersion,
            onStep: step => { operationLog.setStage(step); workerOptions.onStep?.(step); },
            log: message => { operationLog.appendStatus(message, 'worker'); } });
          if (run.ok) {
            operationLog.setStage('finished', 'Host plugin manager applied the update without a restart.');
            finishOwnedTerminal(stateFile, { phase: 'settled', result: { ok: true, matched: 'host-manager' } },
              { lockPath, lease, currentFile });
            Object.assign(status, { state: 'up-to-date', reason: 'host-manager-applied', hostErrorCode: '', nextAction: '', opId });
            checkService.invalidate();
          } else {
            const reason = safeUpdateReason(run.reason);
            // issue #116：宿主拒绝时把 error.code 与稳定动作带进事务，App 才能给“先重启 DSH”这类提示。
            const hostErrorCode = safeHostErrorCode(run.hostErrorCode);
            const nextAction = safeNextAction(run.nextAction);
            operationLog.setStage('failed', `Host plugin manager update failed: ${reason}${hostErrorCode ? ` (${hostErrorCode})` : ''}`);
            // `restart-required` 表示包装好了但要重启才生效：这不回滚，如实报告。
            finishOwnedTerminal(stateFile, { phase: run.reason === 'host-manager-restart-required' ? 'settled' : 'failed',
              rolledBack: false, result: { ok: false, reason,
                ...(hostErrorCode ? { hostErrorCode } : {}), ...(nextAction ? { nextAction } : {}) } },
              { lockPath, lease, currentFile });
            Object.assign(status, { state: run.reason === 'host-manager-restart-required' ? 'restarting' : 'update-failed', reason,
              ...(hostErrorCode ? { hostErrorCode } : {}), ...(nextAction ? { nextAction } : {}), opId });
          }
          operationLog.flush();
        } catch (e) {
          const reason = safeUpdateReason(e?.message);
          try { finishOwnedTerminal(stateFile, { phase: 'failed', result: { ok: false, reason } }, { lockPath, lease, currentFile }); }
          catch { /* lost lease: never overwrite a newer operation */ }
          operationLog.setStage('failed', `Host manager worker failed: ${reason}`);
          operationLog.flush();
          Object.assign(status, { state: 'update-failed', reason, hostErrorCode: '', nextAction: '', opId });
          log('host manager update worker failed');
        } finally {
          // 进程内通道没有外部监督器：worker 一结束（成功或失败）就交还锁。
          releaseMutation();
        }
      });
      return { status: 200, body: { ok: true, action: 'accepted', opId, channel: 'host-manager',
        transaction: publicTransaction(tx, view), check: { ...checked, release: clientReleaseView(checked.release, view) } } };
    }
    let effectiveCheck = checked;
    let npmCandidate = checked.candidate ?? null;
    let preparedNpmArtifacts = null;
    if (npmCandidate?.carrier?.legacyMetadataMissing) {
      cleanupPreparedUpdates();
      const prepared = preparedUpdates.get(opId);
      if (!prepared || prepared.expiresAt <= Date.now() || prepared.prepareId !== body.prepareId) {
        return { status: 200, body: { ok: true, action: 'prepare-required', opId, check: checked } };
      }
      if (prepared.candidate.plugin.version !== npmCandidate.plugin.version
        || prepared.candidate.carrier.version !== npmCandidate.carrier.version
        || prepared.candidate.plugin.integrity !== npmCandidate.plugin.integrity
        || prepared.candidate.carrier.integrity !== npmCandidate.carrier.integrity) {
        return { status: 409, body: { error: 'prepared-candidate-stale', check: checked } };
      }
      npmCandidate = prepared.candidate;
      preparedNpmArtifacts = prepared.artifacts;
      effectiveCheck = { ...checked, candidate: npmCandidate,
        remote: { ...checked.remote, contentSha256: npmCandidate.plugin.contentSha256,
          appVersion: npmCandidate.carrier.appVersion, legacyCarrierMetadata: false } };
      Object.assign(status, effectiveCheck, { hostErrorCode: '', nextAction: '' });
    } else if (body.prepareId) {
      return { status: 409, body: { error: 'prepare-not-required', check: checked } };
    }
    const targetPlugin = checked.release?.plugin ?? npmCandidate?.plugin;
    if (!targetPlugin?.version) return { status: 503, body: { error: 'update-candidate-incomplete' } };
    if (typeof body.targetVersion === 'string' && body.targetVersion !== targetPlugin.version) {
      return { status: 409, body: { error: 'candidate-changed', check: effectiveCheck } };
    }
    // 所有候选/预检校验都已完成：这里才占用跨手机互斥锁，并紧接着落事务。
    const conflict = admitMutation();
    if (conflict) return conflict;
    let lock;
    try {
      lock = acquireLock(lockPath, { opId, stateFile: currentFile });
    } catch (e) {
      releaseMutation();
      throw e;
    }
    if (!lock.ok) {
      releaseMutation();
      return { status: 409, body: { error: lock.error, transaction: publicTransaction(readTransaction(currentFile)) } };
    }
    const lease = lock.lease, stateFile = serverOperationPath(home, lease.generation);
    let operationLog, tx;
    try {
      operationLog = createOperationLog({ home, generation: lease.generation,
        redactPaths: [home, profileDir, workerOptions.pluginRoot, workerOptions.installedRoot] });
      operationLog.setStage('staging', 'NPM plugin update accepted');
      tx = persist(stateFile, { ...workerOptions, opId, phase: 'staging', startedAt: new Date().toISOString(),
        profileDir, release: checked.release ?? null, npmCandidate,
        manifestUrl: checked.release?.manifestUrl ?? '',
        targetVersion: targetPlugin.version, targetContentSha256: targetPlugin.contentSha256 ?? '',
        targetAppVersion: npmCandidate?.carrier?.appVersion ?? checked.release?.app?.version ?? null,
        preparedId: body.prepareId ?? null,
        currentFile, lockPath, lease, attempts: 0 }, { lockPath, lease, currentFile });
    } catch(e) {
      releaseLock(lockPath, lease, { stateFile: currentFile });
      releaseMutation();
      operationLog?.setStage('failed', 'Could not persist update admission state.');
      operationLog?.flush();
      log('plugin update admission state write failed');
      return { status: 500, body: { error: 'update-state-write-failed' } };
    }
    // #183：重启通道把同一 lease 交给外部监督器（宿主重启后的收尾不在本进程）。
    // 交接失败就放弃本次升级：绝不启动一个**没有互斥锁**的写事务。
    if (mutationGrant) {
      let transferred = null;
      try { transferred = mutationGate?.transfer?.(mutationGrant, { opId }); } catch { transferred = { ok: false }; }
      if (!transferred?.ok) {
        try { finishOwnedTerminal(stateFile, { phase: 'failed', result: { ok: false, reason: 'lock-handoff-failed' } },
          { lockPath, lease, currentFile }); } catch { /* lease already gone: do not overwrite */ }
        releaseLock(lockPath, lease, { stateFile: currentFile });
        releaseMutation();
        operationLog.setStage('failed', 'Could not hand the plugin mutation lock to the update supervisor.');
        operationLog.flush();
        log('plugin mutation lock handoff failed');
        return { status: 503, body: { error: 'lock-handoff-failed' } };
      }
    }
    // Consume the in-memory preflight only after the durable transaction accepts the same opId.
    if (preparedNpmArtifacts) {
      clearTimeout(preparedUpdates.get(opId)?.expireTimer);
      preparedUpdates.delete(opId);
    }
    // Only this lease schedules this worker. Same request retries return the saved operation above.
    schedule(async () => {
      try {
        const run = await runner({ ...workerOptions, home, profileDir, fetchImpl, auth, opId,
          release: tx.release ?? null, npmCandidate: tx.npmCandidate ?? null, preparedNpmArtifacts,
          plugin: tx.release?.plugin ?? tx.npmCandidate?.plugin, manifestUrl: tx.manifestUrl,
          onStep: step => { operationLog.setStage(step); workerOptions.onStep?.(step); },
          onOutput: (stream, text) => operationLog.appendChunk(stream, text),
          stateFile, currentFile, lockPath, lease, initialTransaction: tx,
          log: message => { operationLog.appendStatus(message, 'worker'); log('plugin update progress recorded'); } });
        operationLog.flush();
        if (run.ok) {
          operationLog.setStage('restart', 'Plugin install finished; waiting for host restart and health confirmation.');
          Object.assign(status, { state: 'restarting', reason: 'update-staged', hostErrorCode: '', nextAction: '', opId });
          checkService.invalidate();
        } else {
          const reason = safeUpdateReason(run.error);
          // 失败原因必须进日志：详情页要能直接看到，而不是只有一句“看安装输出”。
          operationLog.setStage('failed', `Plugin update failed: ${reason}`);
          Object.assign(status, { state: run.transaction?.phase === 'rolling-back' ? 'rolling-back' : 'update-failed', reason, hostErrorCode: '', nextAction: '', opId });
        }
      } catch(e) {
        // Never clear an install/recovery lease as a generic catch. The armed supervisor owns recovery.
        const latest = readTransaction(stateFile);
        const reason = safeUpdateReason(e.message);
        if (latest && latest.lease?.generation === lease.generation && latest.phase === 'staging') {
          try { finishOwnedTerminal(stateFile, { phase: 'failed', result: { ok: false, reason }, expectedPhases: ['staging'] }, { lockPath, lease, currentFile }); }
          catch { /* lost lease: do not overwrite a newer operation */ }
        }
        operationLog.setStage('failed', `Update worker failed: ${reason}`);
        operationLog.flush();
        Object.assign(status, { state: 'update-failed', reason, hostErrorCode: '', nextAction: '', opId }); log('plugin update worker failed');
      } finally {
        // 只有事务进入终态才交还互斥锁：restart-pending / installing / rolling-back
        // 仍由外部监督器负责，宿主重启后由启动结算读事务终态移除遗留锁。
        const latest = readTransaction(stateFile);
        if (latest && isTerminalPhase(latest.phase)) releaseMutation();
        if (preparedNpmArtifacts?.workDir) removePreparedWorkDir(preparedNpmArtifacts.workDir);
      }
    });
    return { status: 200, body: { ok: true, action: 'accepted', opId,
      transaction: publicTransaction(tx, view), check: { ...effectiveCheck, release: clientReleaseView(effectiveCheck.release, view) } } };
  }
  return {
    submit,
    check: checking,
    prepare,
    checkSync: () => checkService.checkSync(),
    checkForSubmit: () => checkService.checkForSubmit(),
    startAsyncCheck: (options) => checkService.startAsync(options),
    getAsyncCheck: (checkId) => checkService.getAsync(checkId),
    invalidateCheck: () => checkService.invalidate(),
  };
}
