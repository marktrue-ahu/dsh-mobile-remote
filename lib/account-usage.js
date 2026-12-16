// 用量与额度领域归一化：无第三方运行时依赖（仅 Node 内置模块），便于服务端单测与其它宿主复用。
import { createHash } from 'node:crypto';

/** 额度窗口标签：优先使用 provider 约定名称，未知窗口保持稳定可读。 */
export function usageWindowLabel(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return null;
  if (value === 18_000) return '5h';
  if (value === 604_800) return 'weekly';
  if (value === 2_592_000) return 'monthly';
  if (value % 604_800 === 0) return `${value / 604_800}w`;
  if (value % 3_600 === 0) return `${value / 3_600}h`;
  if (value % 60 === 0) return `${value / 60}m`;
  return `${value}s`;
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return undefined;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function clampPercent(value) {
  const number = finiteNumber(value);
  return number === undefined || number < 0 || number > 100 ? undefined : number;
}

function isoFromUnixSeconds(value) {
  const seconds = finiteNumber(value);
  if (seconds === undefined || seconds <= 0) return undefined;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function isoFromDate(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** DeepSeek /user/balance 的顶层投影；优先选择 CNY 余额项。 */
export function normalizeDeepSeekBalance(data) {
  const infos = data && typeof data === 'object' && !Array.isArray(data) ? data.balance_infos : undefined;
  const validInfos = Array.isArray(infos) ? infos.filter((item) => item && typeof item === 'object' && !Array.isArray(item)) : [];
  const first = validInfos.find((item) => item.currency === 'CNY') ?? validInfos[0];
  const amount = first ? finiteNumber(first.total_balance) : undefined;
  if (!first || amount === undefined) throw new Error('invalid deepseek balance');
  return {
    amount: String(first.total_balance),
    currency: typeof first.currency === 'string' && first.currency !== '' ? first.currency : 'CNY',
    available: data.is_available !== false && first.is_available !== false,
  };
}

/**
 * dsh-codex-connect 的无密钥投影 → 手机额度领域模型。
 * 保留主 bucket 与 additional_rate_limits 的全部有效窗口，仅返回百分比/金额/窗口，不接触 OAuth token。
 */
export function normalizeCodexUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) throw new Error('invalid codex usage');
  if (usage.rateLimits !== undefined && !Array.isArray(usage.rateLimits)) throw new Error('invalid codex rate limits');
  const rateLimits = (usage.rateLimits ?? []).filter((bucket) => bucket && typeof bucket === 'object' && !Array.isArray(bucket));
  const primaryIndex = rateLimits.findIndex((bucket) => bucket.id === 'codex');
  const orderedBuckets = primaryIndex >= 0
    ? [rateLimits[primaryIndex], ...rateLimits.filter((_, index) => index !== primaryIndex)]
    : rateLimits;
  const windows = [];
  for (const [bucketIndex, bucket] of orderedBuckets.entries()) {
    if (!Array.isArray(bucket.windows)) continue;
    const bucketName = typeof bucket.name === 'string' && bucket.name.trim() !== ''
      ? bucket.name.trim().slice(0, 80)
      : typeof bucket.id === 'string' && bucket.id.trim() !== '' ? bucket.id.trim().slice(0, 80) : undefined;
    const seenInBucket = new Set();
    for (const item of bucket.windows) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const baseWindow = usageWindowLabel(item.windowSeconds);
      const remainingPercent = clampPercent(item.remainingPercent);
      const resetAt = isoFromUnixSeconds(item.resetAt);
      if (!baseWindow || seenInBucket.has(baseWindow) || remainingPercent === undefined) continue;
      seenInBucket.add(baseWindow);
      const window = bucketIndex === 0 || !bucketName ? baseWindow : `${bucketName} · ${baseWindow}`;
      windows.push({ window, remainingPercent, ...(resetAt ? { resetAt } : {}) });
    }
  }
  const individual = usage.individualLimit;
  let individualLimit;
  if (individual && typeof individual === 'object' && !Array.isArray(individual)) {
    const limit = finiteNumber(individual.limit);
    const used = finiteNumber(individual.used);
    const remaining = finiteNumber(individual.remaining);
    const remainingPercent = clampPercent(individual.remainingPercent ?? (limit > 0 && remaining !== undefined ? remaining / limit * 100 : undefined));
    if (limit !== undefined && used !== undefined && remaining !== undefined && limit > 0 && remainingPercent !== undefined) {
      individualLimit = {
        limit: String(individual.limit),
        used: String(individual.used),
        remaining: String(individual.remaining),
        remainingPercent,
      };
    }
  }
  const credits = usage.credits;
  let codexCredits;
  if (credits && typeof credits === 'object' && !Array.isArray(credits) && typeof credits.unlimited === 'boolean') {
    if (credits.unlimited) {
      codexCredits = { unlimited: true };
    } else if (typeof credits.balance === 'string' && credits.balance.trim() !== '') {
      codexCredits = { unlimited: false, balance: credits.balance };
    } else if (finiteNumber(credits.balance) !== undefined) {
      codexCredits = { unlimited: false, balance: String(credits.balance) };
    } else {
      // balance 是可选字段，但 unlimited=false 仍是一个有效、可展示的 Credits 状态。
      codexCredits = { unlimited: false };
    }
  }
  if (windows.length === 0 && individualLimit === undefined && codexCredits === undefined) throw new Error('codex usage has no usable allowance');
  return {
    windows,
    ...(individualLimit ? { individualLimit } : {}),
    ...(codexCredits ? { credits: codexCredits } : {}),
  };
}

/** OpenCode Go usage payload → 剩余百分比窗口；无效窗口单独跳过，限流窗口保留。 */
export function normalizeOpenCodeUsage(payload) {
  const usage = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload.usage ?? payload) : undefined;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) throw new Error('invalid opencode usage');
  const windows = [];
  for (const [key, label] of [['rolling', '5h'], ['weekly', 'weekly'], ['monthly', 'monthly']]) {
    const detail = usage[key];
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) continue;
    const status = detail.status;
    if (status !== undefined && status !== null && status !== 'ok' && status !== 'rate-limited') continue;
    const usedPercent = clampPercent(detail.percent);
    if (usedPercent === undefined) continue;
    // percent=0 时 OpenCode 返回的是 now+window 占位值，不是可展示的 resetAt。
    const resetAt = usedPercent === 0 ? undefined : isoFromDate(detail.resetsAt);
    windows.push({
      window: label,
      remainingPercent: 100 - usedPercent,
      ...(status === 'rate-limited' ? { limited: true } : {}),
      ...(resetAt ? { resetAt } : {}),
    });
  }
  if (windows.length === 0) throw new Error('opencode usage has no usable windows');
  return { windows };
}

/**
 * issue #230：账号级稳定失败码（allow-list）。
 * 账号级失败只暴露这里的稳定码，绝不返回异常原文、HTTP 原文、路径或凭据。
 */
export const ACCOUNT_FAILURE = Object.freeze({
  unsupportedMultiAccount: 'unsupported-multi-account',
  needsRelogin: 'needs-relogin',
  missingCredential: 'missing-credential',
  timeout: 'timeout',
  providerUnavailable: 'provider-unavailable',
});

function accountErrorParts(err) {
  const name = typeof err?.name === 'string'
    ? err.name
    : (typeof err?.cause?.name === 'string' ? err.cause.name : '');
  const code = typeof err?.code === 'string'
    ? err.code
    : (typeof err?.cause?.code === 'string' ? err.cause.code : '');
  return { name, code };
}

function isTimeoutError(err) {
  const { name, code } = accountErrorParts(err);
  return name === 'TimeoutError'
    || name === 'AbortError'
    || code === 'UND_ERR_CONNECT_TIMEOUT'
    || code === 'ETIMEDOUT';
}

/** Codex 账号级失败 → 稳定失败码：reauth→needs-relogin，超时→timeout，其它→provider-unavailable。 */
export function codexAccountFailureCode(err) {
  const { code } = accountErrorParts(err);
  if (code === 'OPENAI_CODEX_REAUTH_REQUIRED') return ACCOUNT_FAILURE.needsRelogin;
  if (isTimeoutError(err)) return ACCOUNT_FAILURE.timeout;
  return ACCOUNT_FAILURE.providerUnavailable;
}

/** OpenCode Go 账号级失败 → 稳定失败码（无 reauth 码，超时→timeout，其它→provider-unavailable）。 */
export function openCodeAccountFailureCode(err) {
  if (isTimeoutError(err)) return ACCOUNT_FAILURE.timeout;
  return ACCOUNT_FAILURE.providerUnavailable;
}

const EMAIL_IN_TEXT_PATTERN = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu;

/**
 * 文本中嵌入的完整邮箱就地脱敏（GitLab #234）：本地部分保留前 2 字符 + `••`，域名保留，
 * 例如 `ahu.marktrue@qq.com` → `ah••@qq.com`；本地部分仅 2/1 字符时只保留 1/0 字符，
 * 保证不出现完整本地部分。已是脱敏形态（含 `*`/`•`）的文本不匹配、原样保留。
 */
export function maskEmailsInLabel(value) {
  if (typeof value !== 'string' || value === '') return value;
  return value.replace(EMAIL_IN_TEXT_PATTERN, (token) => {
    const at = token.lastIndexOf('@');
    if (at <= 0) return token;
    const local = token.slice(0, at);
    const domain = token.slice(at + 1);
    const keep = local.length > 2 ? 2 : Math.max(0, local.length - 1);
    // 可见前缀去掉尾部标点（如 a.b → a），避免输出 a.•• 这类带尾点的形态。
    const visible = local.slice(0, keep).replace(/[._%+-]+$/, '');
    return `${visible}••@${domain}`;
  });
}

/** 账号显示标签：清理控制字符、脱敏其中完整邮箱、限制长度，并保证非空（防御性回退 Account N）。 */
export function sanitizeAccountLabel(value, index = 0, maxLength = 128) {
  const normalized = typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  if (normalized === '') {
    const n = Number.isFinite(index) ? Math.max(1, Math.floor(index) + 1) : 1;
    return `Account ${n}`;
  }
  // 先脱敏再截断：避免截断把邮箱切成“本地部分完整 + 域名半截”的形态。
  const masked = maskEmailsInLabel(normalized);
  const limit = Number.isFinite(maxLength) && maxLength > 1 ? Math.floor(maxLength) : 128;
  return masked.length <= limit ? masked : `${masked.slice(0, limit - 1)}…`;
}

/**
 * 脱敏邮箱兜底：插件已提供脱敏投影（p***@example.com / p••@example.com）时原样保留；
 * 若上游意外给出完整邮箱，则就地遮罩，保证响应绝不出现完整邮箱。
 */
export function sanitizeMaskedEmail(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, '').trim();
  if (normalized === '' || normalized.length > 320) return undefined;
  const at = normalized.lastIndexOf('@');
  if (at <= 0 || at === normalized.length - 1) {
    return /[*•]/.test(normalized) ? normalized : undefined;
  }
  const local = normalized.slice(0, at);
  const domain = normalized.slice(at + 1);
  if (/[*•]/.test(local) || /[*•]/.test(domain)) return normalized;
  return `${local.slice(0, Math.min(2, local.length))}••@${domain}`;
}

const OPENCODE_ACCOUNT_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OPENCODE_MAX_ACCOUNTS = 20;
const OPENCODE_DEFAULT_ACCOUNT_REF = 'OPENCODE_API_KEY';
const OPENCODE_ACCOUNT_PLANS = new Set(['go', 'go-plus', 'go-teams']);

/**
 * legacy 环境账号的响应 id：按 apiKeyEnv 派生稳定哈希，绝不含 ref 原文。
 * 同一 ref 在已存 legacy 条目与合成账号之间映射到同一 id。
 */
function opaqueLegacyAccountId(apiKeyEnv) {
  for (let salt = 0; salt < 1_000_000; salt += 1) {
    const digest = createHash('sha256')
      .update(`opencode-go:legacy:${salt}:${apiKeyEnv}`)
      .digest('hex')
      .slice(0, 32);
    const candidate = `legacy-${digest}`;
    if (!candidate.includes(apiKeyEnv)) return candidate;
  }
  return `legacy-${createHash('sha256').update(`opencode-go:legacy:${apiKeyEnv}`).digest('hex').slice(0, 32)}`;
}

/** label 非空且不得夹带任何 apiKeyEnv/ref。 */
function safeOpenCodeLabel(rawName, index, refs) {
  const label = sanitizeAccountLabel(rawName, index, 80);
  for (const ref of refs) {
    if (label.includes(ref)) return `Account ${index + 1}`;
  }
  return label;
}

/**
 * 解析 `opencode-go` 设置行中的多账号配置（issue #230，对齐 dsh-opencode-go 0.6.3 契约；
 * `llm-opencode-go` 旧迁移 id 的兼容回退由 `lib/index.js` 的 `readOpenCodeSettingsStrict` 负责。
 * GitLab #234：宿主 settings 以 profile 插件条目 id `opencode-go` 为 ns，不再以 LLM provider 名读取）。
 *
 * 对齐 `accountRefOf` / `accountsOf` / `assertAccounts`：
 * - `activeRef = apiKeyEnv || "OPENCODE_API_KEY"`；
 * - 接受已存 legacy 条目 `{id:"legacy:<ref>", name:"", apiKeyEnv:"<ref>"}`（空 name 仅 legacy 允许）；
 * - activeRef 命中已存账号时把该账号移到最前；未命中时按插件规则合成 legacy 活跃账号并置首；
 * - legacy 条目（已存/合成）的 id 映射为不含 ref 的不透明稳定键；label 非空且不泄 ref；
 * - `{ multi: false }`：设置缺失 / accounts 缺失、null 或空数组 / 旧宿主 → 沿用单凭据路径；
 * - `{ error: true }`：设置形状异常 / 账号条目非法 / 重复 → 来源级失败（无法安全枚举）。
 */
export function parseOpenCodeAccounts(settingsValue) {
  if (settingsValue === undefined || settingsValue === null) return { multi: false };
  if (typeof settingsValue !== 'object' || Array.isArray(settingsValue)) return { error: true };
  const rawAccounts = settingsValue.accounts;
  if (rawAccounts === undefined || rawAccounts === null) return { multi: false };
  if (!Array.isArray(rawAccounts)) return { error: true };
  if (rawAccounts.length === 0) return { multi: false };
  if (rawAccounts.length > OPENCODE_MAX_ACCOUNTS) return { error: true };

  const activeRaw = settingsValue.apiKeyEnv;
  let activeRef;
  if (activeRaw === undefined || activeRaw === null || activeRaw === '') {
    activeRef = OPENCODE_DEFAULT_ACCOUNT_REF;
  } else if (typeof activeRaw === 'string'
    && OPENCODE_ACCOUNT_REF_PATTERN.test(activeRaw)
    && activeRaw !== 'DEEPSEEK_API_KEY') {
    activeRef = activeRaw;
  } else {
    return { error: true };
  }

  // 对齐 assertAccounts：形状、legacy id 约束、空 name 约束、plan/参与池字段、重复 id/ref。
  const refs = new Set();
  const rawIds = new Set();
  for (const entry of rawAccounts) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { error: true };
    const { id, name, apiKeyEnv, plan, participateInSubagentPool } = entry;
    if (typeof id !== 'string' || id.trim() === '' || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) {
      return { error: true };
    }
    if (rawIds.has(id)) return { error: true };
    if (typeof apiKeyEnv !== 'string'
      || !OPENCODE_ACCOUNT_REF_PATTERN.test(apiKeyEnv)
      || apiKeyEnv === 'DEEPSEEK_API_KEY'
      || refs.has(apiKeyEnv)) return { error: true };
    const legacyId = `legacy:${apiKeyEnv}`;
    if (id.startsWith('legacy:') && id !== legacyId) return { error: true };
    if (typeof name !== 'string' || name.length > 80) return { error: true };
    if (name.trim() === '' && id !== legacyId) return { error: true };
    if (plan !== undefined && !OPENCODE_ACCOUNT_PLANS.has(plan)) return { error: true };
    if (participateInSubagentPool !== undefined && typeof participateInSubagentPool !== 'boolean') return { error: true };
    rawIds.add(id);
    refs.add(apiKeyEnv);
  }
  // 上限包含活动引用：恰好 20 个且 activeRef 未命中时，插件合成 legacy 账号会超限而被 assertAccounts 拒绝。
  if (rawAccounts.length === OPENCODE_MAX_ACCOUNTS && !rawAccounts.some((entry) => entry.apiKeyEnv === activeRef)) {
    return { error: true };
  }

  // 非 legacy 账号 id 不得包含任何凭据 ref（响应绝不返回 apiKeyEnv/ref）。
  for (const entry of rawAccounts) {
    if (entry.id === `legacy:${entry.apiKeyEnv}`) continue;
    for (const ref of refs) {
      if (entry.id === ref || entry.id.includes(ref)) return { error: true };
    }
  }

  const normalized = rawAccounts.map((entry) => {
    const isLegacy = entry.id === `legacy:${entry.apiKeyEnv}`;
    return {
      id: isLegacy ? opaqueLegacyAccountId(entry.apiKeyEnv) : entry.id,
      rawName: entry.name,
      apiKeyEnv: entry.apiKeyEnv,
    };
  });

  // 对齐 accountsOf：活动账号在前（命中则 moveAccountFirst；未命中则合成 legacy 活跃账号置首）。
  const matchedIndex = normalized.findIndex((account) => account.apiKeyEnv === activeRef);
  const ordered = matchedIndex >= 0
    ? (matchedIndex === 0
      ? normalized
      : [normalized[matchedIndex], ...normalized.slice(0, matchedIndex), ...normalized.slice(matchedIndex + 1)])
    : [{
      id: opaqueLegacyAccountId(activeRef),
      rawName: '',
      apiKeyEnv: activeRef,
    }, ...normalized];
  if (ordered.length > OPENCODE_MAX_ACCOUNTS) return { error: true };

  const allRefs = new Set([...refs, activeRef]);
  const ids = new Set();
  const accounts = [];
  for (const [index, account] of ordered.entries()) {
    if (ids.has(account.id)) return { error: true };
    ids.add(account.id);
    accounts.push({
      id: account.id,
      label: safeOpenCodeLabel(account.rawName, index, allRefs),
      apiKeyEnv: account.apiKeyEnv,
    });
  }
  return { multi: true, activeRef, accounts };
}
