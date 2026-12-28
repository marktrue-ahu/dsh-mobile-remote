// #231 / #246：宿主设置写入审计（T8 写入元数据；T11 查询另做）。
//
// 约束（note 4959 §5）：
//   - 存储只落在实际 profile 私有数据目录 `<profileDir>/mobile-remote/settings-audit/v1.json`；
//     父目录 0700、文件 0600、拒绝符号链接/归属不符/损坏文件 → 审计不可用并关闭写入；
//   - 锁内读改 + 同目录临时文件原子替换 + fsync；保留最近 500 条且不超过 90 天（先到者）；
//   - 记录只含规范化元数据（时间/来源/namespace/字段路径模板/动作/结果/revision/requestId），
//     绝不含值、密钥、引用名、摘要、差异、草稿、原始异常或动态键；
//   - 启动时遗留 pending 标 unknown（不自动补写）；终态落盘失败保留 pending 并关闭后续写。
import crypto from "node:crypto";
import fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

export const SETTINGS_AUDIT_RETENTION = Object.freeze({ maxRecords: 500, maxDays: 90 });
export const SETTINGS_AUDIT_VERSION = 1;

export class SettingsAuditError extends Error {
	constructor(reason = "audit-unavailable") {
		super(reason === "audit-capacity" ? "settings audit capacity full" : "settings audit unavailable");
		this.name = "SettingsAuditError";
		this.code = "audit-unavailable";
		this.reason = reason;
	}
}

export const settingsAuditPath = (profileDir) =>
	join(String(profileDir ?? ""), "mobile-remote", "settings-audit", "v1.json");

const SAFE_NS = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,199}$/;
const SAFE_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_PATH_SEGMENT = /^[A-Za-z0-9_.*-]{1,64}$/;
const SAFE_REASON_CODE = /^[a-z][a-z0-9-]{0,47}$/;
const ALLOWED_RESULTS = new Set(["pending", "applied", "rejected", "validation-failed", "conflict", "failed", "unknown"]);
const ALLOWED_ACTIONS = new Set(["set", "unset"]);
// T11 查询 DTO：结果保留六态 + 旧 failed；reasonCode 只输出固定稳定码，未知省略。
const PUBLIC_REASON_CODES = new Set([
	"audit-unavailable", "capability-unavailable", "confirmation-required", "epoch-changed",
	"host-error", "internal-error", "malformed", "mapping-changed", "namespace-gone",
	"policy-denied", "request-reused", "revision-conflict", "schema-changed", "validation",
	"validation-failed", "invalid-value", "invalid-type", "not-in-enum", "out-of-range",
	"too-long", "too-short", "invalid-step", "configured-unknown", "override-unproven",
	"credential-policy-denied", "credential-identity-unproven", "credential-ref-unresolved",
	"credential-ref-out-of-scope", "credential-not-managed", "credential-source-unknown",
	"credential-shared-ref", "credential-shared-unconfirmed", "credential-mapping-changed",
	"credential-ambient-present", "credential-service-unavailable",
	"custom-schema-unproven", "custom-api-unproven", "custom-provider-disabled", "port-not-allowed",
	"not-json", "too-large", "rate-limited", "process-restart", "dedicated-write-disabled",
	"ticket-expired", "target-changed", "outcome-unknown", "in-progress",
]);
const QUERY_SNAPSHOT_TTL_MS = 5 * 60 * 1000;
// 进程随机标识（kid 前缀）+ 签名密钥：旧进程/密钥轮换后的游标 kid 不匹配 → 410 cursor-expired，
// 绝不复用旧快照；同进程实例重建由快照不存在 → 410 cursor-expired。
const PROCESS_QUERY_KEY_ID = crypto.randomBytes(8).toString("hex");
const PROCESS_QUERY_CURSOR_SECRET = crypto.randomBytes(32);
const QUERY_SNAPSHOT_MAX = 64;
const QUERY_MAX_ITEMS = 500;
const SAFE_CURSOR = /^[0-9a-f]{16}\.[A-Za-z0-9_-]{1,4096}\.[A-Za-z0-9_-]{16,128}$/;
const SAFE_SNAPSHOT_ID = /^[0-9a-f]{32}$/;
const SAFE_DTO_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// 可信静态字段路径段白名单（显式表，不做任意字符过滤/动态值透传）；动态段仅允许 `*`，
// 不可证明的旧字段路径在 DTO 中折叠为 unknown。
const TRUSTED_STATIC_AUDIT_SEGMENTS = new Set([
	"apiKey", "backupKey", "title", "count", "model", "models", "provider", "providers",
	"enabled", "level", "search", "webSearch", "maxContentChars", "name", "displayName",
	"baseURL", "apiKeyEnv", "searchApiKeyEnv", "fetchApiKeyEnv", "defaultPreset", "default",
	"selectedDefault", "agentPreset", "permissionPreset", "defaultContextWindow", "maxTokens",
	"maxUses", "maxActiveSubagents", "maxParallelToolCalls", "maxDepth", "reasoningEffort",
	"supported", "config", "plugin", "plugins", "indexes", "registries", "permissions",
	"settings", "timeout", "timeoutMs", "retries", "teamMode", "team", "permission", "agent",
	"agents", "accounts", "teams", "custom", "options", "flags", "values", "rules",
]);
const trustedAuditPathTemplate = (pathTemplate) => {
	if (typeof pathTemplate !== "string" || pathTemplate === "") return "unknown";
	if (pathTemplate === "unknown" || pathTemplate === "*") return pathTemplate;
	if (pathTemplate.length > 512) return "unknown";
	const segments = pathTemplate.split(".");
	if (segments.length === 0 || segments.length > 64) return "unknown";
	for (const segment of segments) {
		if (segment === "*") continue;
		if (!TRUSTED_STATIC_AUDIT_SEGMENTS.has(segment)) return "unknown";
	}
	return segments.join(".");
};

const publicAuditRecord = (record) => {
	// DTO 严格校验：id 必须 UUID；不可信 id 整条省略（不输出非规范标识）。
	if (typeof record?.id !== "string" || !SAFE_DTO_UUID.test(record.id)) return null;
	const item = {
		id: record.id,
		at: isoOfMs(Date.parse(record.at)),
		source: record.source === "mobileDedicated" ? "mobileDedicated" : "mobile",
		ns: record.ns,
		fields: record.fields.map((field) => ({
			pathTemplate: trustedAuditPathTemplate(field.pathTemplate),
			action: field.action,
		})),
		result: record.result,
		requestId: record.requestId,
	};
	// revision 只接受安全整数；非安全/越界值不输出（不截断、不伪造）。
	if (Number.isSafeInteger(record.revisionBefore) && record.revisionBefore >= 0) item.revisionBefore = record.revisionBefore;
	if (Number.isSafeInteger(record.revisionAfter) && record.revisionAfter >= 0) item.revisionAfter = record.revisionAfter;
	if (typeof record.reasonCode === "string" && PUBLIC_REASON_CODES.has(record.reasonCode)) item.reasonCode = record.reasonCode;
	return item;
};

const nowMsOf = (now) => {
	try {
		const value = typeof now === "function" ? now() : new Date();
		if (value instanceof Date) return value.getTime();
		if (typeof value === "number" && Number.isFinite(value)) return value;
		if (typeof value === "string") {
			const parsed = Date.parse(value);
			if (Number.isFinite(parsed)) return parsed;
		}
	} catch { /* fall through */ }
	return Date.now();
};

const isoOfMs = (ms) => new Date(ms).toISOString();

const sanitizeNs = (value) => (typeof value === "string" && SAFE_NS.test(value) ? value : "unknown");

const sanitizeRequestId = (value) => (typeof value === "string" && SAFE_REQUEST_ID.test(value) ? value : "invalid");

const sanitizePathTemplate = (path) => {
	if (Array.isArray(path) && path.length > 0 && path.length <= 64) {
		const out = [];
		for (const segment of path) {
			const text = typeof segment === "string" ? segment : "";
			if (!SAFE_PATH_SEGMENT.test(text)) return "unknown";
			out.push(text);
		}
		return out.join(".");
	}
	if (typeof path === "string" && path !== "" && path.length <= 512) {
		const segments = path.split(".");
		if (segments.length > 0 && segments.every((segment) => SAFE_PATH_SEGMENT.test(segment))) return segments.join(".");
	}
	return "unknown";
};

export const sanitizeAuditFields = (fields) => {
	const out = [];
	const seen = new Set();
	for (const item of Array.isArray(fields) ? fields : []) {
		if (out.length >= 64) break;
		const action = typeof item?.action === "string" && ALLOWED_ACTIONS.has(item.action) ? item.action : null;
		if (!action) continue;
		const pathTemplate = sanitizePathTemplate(item?.pathTemplate ?? item?.path);
		const key = `${pathTemplate}\u0000${action}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ pathTemplate, action });
	}
	return out;
};

const buildRecord = ({ entry, atMs, id }) => {
	const record = {
		id,
		at: isoOfMs(atMs),
		source: entry?.source === "mobileDedicated" ? "mobileDedicated" : "mobile",
		ns: sanitizeNs(entry?.ns),
		fields: sanitizeAuditFields(entry?.fields),
		result: ALLOWED_RESULTS.has(entry?.result) ? entry.result : "unknown",
		requestId: sanitizeRequestId(entry?.requestId),
	};
	if (typeof entry?.reasonCode === "string" && SAFE_REASON_CODE.test(entry.reasonCode)) record.reasonCode = entry.reasonCode;
	if (Number.isInteger(entry?.revisionBefore) && entry.revisionBefore >= 0) record.revisionBefore = entry.revisionBefore;
	if (Number.isInteger(entry?.revisionAfter) && entry.revisionAfter >= 0) record.revisionAfter = entry.revisionAfter;
	return record;
};

const validRecord = (record) => {
	if (record === null || typeof record !== "object" || Array.isArray(record)) return false;
	if (typeof record.id !== "string" || record.id === "" || typeof record.at !== "string") return false;
	if (!Number.isFinite(Date.parse(record.at))) return false;
	if (record.source !== "mobile" && record.source !== "mobileDedicated") return false;
	if (typeof record.ns !== "string" || record.ns === "") return false;
	if (!Array.isArray(record.fields)) return false;
	if (!record.fields.every((field) => field && typeof field.pathTemplate === "string" && ALLOWED_ACTIONS.has(field.action))) return false;
	if (!ALLOWED_RESULTS.has(record.result)) return false;
	if (typeof record.requestId !== "string" || record.requestId === "") return false;
	if (record.reasonCode !== undefined && (typeof record.reasonCode !== "string" || !SAFE_REASON_CODE.test(record.reasonCode))) return false;
	for (const key of ["revisionBefore", "revisionAfter"]) {
		if (record[key] !== undefined && (!Number.isInteger(record[key]) || record[key] < 0)) return false;
	}
	// 白名单：加载时丢弃任何额外字段，保证值/密钥/异常永不被带入后续写回。
	const clean = {
		id: record.id,
		at: isoOfMs(Date.parse(record.at)),
		source: record.source,
		ns: sanitizeNs(record.ns),
		fields: sanitizeAuditFields(record.fields),
		result: record.result,
		requestId: sanitizeRequestId(record.requestId),
	};
	if (record.reasonCode !== undefined) clean.reasonCode = record.reasonCode;
	if (record.revisionBefore !== undefined) clean.revisionBefore = record.revisionBefore;
	if (record.revisionAfter !== undefined) clean.revisionAfter = record.revisionAfter;
	return clean;
};

const pruneRecords = (records, currentMs) => {
	const cutoff = currentMs - SETTINGS_AUDIT_RETENTION.maxDays * 24 * 60 * 60 * 1000;
	const pending = [];
	const done = [];
	for (const record of records) {
		const time = Date.parse(record.at);
		if (!Number.isFinite(time)) continue;
		if (record.result === "pending") {
			// 未完成 pending 永不因留存/数量淘汰（由实例所有权恢复决定终态）。
			pending.push(record);
			continue;
		}
		if (time < cutoff) continue;
		if (time > currentMs + 5 * 60 * 1000) continue; // 不接受明显未来时间
		done.push(record);
	}
	const doneLimit = Math.max(0, SETTINGS_AUDIT_RETENTION.maxRecords - pending.length);
	const keptDone = doneLimit > 0 ? done.slice(-doneLimit) : [];
	const keptDoneIds = new Set(keptDone.map((record) => record.id));
	return records.filter((record) => record.result === "pending" || keptDoneIds.has(record.id));
};

const ACTIVE_AUDIT_INSTANCES = new Set();

const sleepWait = () => {
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
	} catch { /* fallback busy-ish */ }
};

/**
 * @param {{profileDir?: string, now?: () => Date|number|string, pluginRoot?: string, lockWaitMs?: number}} options
 */
export function createHostSettingsAuditStore({ profileDir = "", now = () => new Date(), pluginRoot = "", lockWaitMs = 1500 } = {}) {
	const instanceId = crypto.randomUUID();
	const activeKey = `${process.pid}:${instanceId}`;
	ACTIVE_AUDIT_INSTANCES.add(activeKey);
	let available = false;
	let closedReason = "audit-profile-unavailable";
	let realProfile = "";
	let profileOwnerUid = -1;
	let profileOwnerGid = -1;
	let baseDir = "";
	let topDir = "";
	let filePath = "";
	let lockPath = "";
	let fileEverExisted = false;
	let topIdentity = null;
	let baseIdentity = null;
	const querySnapshots = new Map();
	const signQuery = (data) => crypto.createHmac("sha256", PROCESS_QUERY_CURSOR_SECRET).update(data).digest("base64url");
	const validCursorPayload = (payload) => {
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
		if (payload.v !== 1) return false;
		if (typeof payload.sid !== "string" || !SAFE_SNAPSHOT_ID.test(payload.sid)) return false;
		if (!Number.isInteger(payload.pos) || payload.pos < 0) return false;
		if (payload.ns !== null && (typeof payload.ns !== "string" || !SAFE_NS.test(payload.ns))) return false;
		if (payload.requestId !== null && (typeof payload.requestId !== "string" || !SAFE_REQUEST_ID.test(payload.requestId))) return false;
		return true;
	};
	const encodeCursor = (payload) => {
		const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
		return `${PROCESS_QUERY_KEY_ID}.${data}.${signQuery(data)}`;
	};
	const decodeCursor = (token) => {
		if (typeof token !== "string" || !SAFE_CURSOR.test(token)) return { status: "invalid" };
		const [kid, data, signature] = token.split(".");
		let payload;
		try { payload = JSON.parse(Buffer.from(data, "base64url").toString("utf8")); } catch { return { status: "invalid" }; }
		if (!validCursorPayload(payload)) return { status: "invalid" };
		// 旧进程/签名密钥轮换：kid 不匹配但载荷结构合法 → 明确过期（410），不按非法游标（400）。
		if (kid !== PROCESS_QUERY_KEY_ID) return { status: "expired" };
		const expected = Buffer.from(signQuery(data), "utf8");
		const given = Buffer.from(signature, "utf8");
		if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return { status: "invalid" };
		return { status: "ok", payload };
	};
	const pruneQuerySnapshots = (currentMs) => {
		for (const [id, snap] of querySnapshots) {
			if (currentMs - snap.atMs > QUERY_SNAPSHOT_TTL_MS) querySnapshots.delete(id);
		}
	};

	const fail = (reason) => {
		available = false;
		closedReason = reason;
		return false;
	};
	const status = () => (available
		? { available: true, reason: "" }
		: { available: false, reason: "audit-unavailable" });

	const ensureAvailable = () => {
		if (!available) throw new SettingsAuditError(closedReason);
	};

	const setup = () => {
		if (typeof profileDir !== "string" || profileDir === "" || !isAbsolute(profileDir)) return fail("audit-profile-unavailable");
		let lst;
		try { lst = fs.lstatSync(profileDir); } catch { return fail("audit-profile-unavailable"); }
		if (lst.isSymbolicLink() || !lst.isDirectory()) return fail("audit-profile-unavailable");
		try {
			realProfile = fs.realpathSync(profileDir);
			const st = fs.statSync(realProfile);
			if (!st.isDirectory()) return fail("audit-profile-unavailable");
			// 以可信 profile 根的所有者为归属基准；进程可能是 root 而 profile 归普通用户，
			// 新建审计目录/文件时显式 chown 回该所有者，后续读改都校验归属一致。
			profileOwnerUid = st.uid;
			profileOwnerGid = st.gid;
		} catch { return fail("audit-profile-unavailable"); }
		const resolved = resolve(realProfile);
		if (resolved === sep || resolved === resolve(tmpdir()) || resolved === resolve(homedir())) return fail("audit-profile-unavailable");
		if (typeof pluginRoot === "string" && pluginRoot !== "") {
			try {
				const realPlugin = fs.realpathSync(pluginRoot);
				if (resolved === realPlugin || resolved.startsWith(realPlugin + sep)) return fail("audit-profile-unavailable");
			} catch { /* plugin root missing is fine */ }
		}
		const ensurePrivateDir = (dir) => {
			let exists = false;
			try {
				const st = fs.lstatSync(dir);
				if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("bad-dir");
				exists = true;
			} catch (error) {
				if (error?.code !== "ENOENT") throw error;
			}
			if (!exists) fs.mkdirSync(dir, { mode: 0o700 });
			let st = fs.lstatSync(dir);
			if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("bad-dir");
			if (st.uid !== profileOwnerUid) {
				if (exists) throw new Error("bad-owner");
				fs.chownSync(dir, profileOwnerUid, profileOwnerGid);
				st = fs.lstatSync(dir);
				if (st.uid !== profileOwnerUid) throw new Error("bad-owner");
			}
			fs.chmodSync(dir, 0o700);
			const real = fs.realpathSync(dir);
			if (!(real === realProfile || real.startsWith(realProfile + sep))) throw new Error("escape");
			return { dev: st.dev, ino: st.ino };
		};
		try {
			const top = join(realProfile, "mobile-remote");
			topDir = top;
			topIdentity = ensurePrivateDir(top);
			baseDir = join(top, "settings-audit");
			baseIdentity = ensurePrivateDir(baseDir);
			filePath = join(baseDir, "v1.json");
			lockPath = join(baseDir, "v1.json.lock");
			if (fs.existsSync(filePath)) {
				const st = fs.lstatSync(filePath);
				if (st.isSymbolicLink() || !st.isFile()) throw new Error("bad-file");
				if (st.uid !== profileOwnerUid) throw new Error("bad-owner");
				fs.chmodSync(filePath, 0o600);
				fileEverExisted = true;
			}
		} catch {
			return fail("audit-dir-invalid");
		}
		available = true;
		closedReason = "";
		return true;
	};

	/** 每次锁内读改前重新验证目录身份/权限/归属（文件缺失在 readStore 单独 fail-closed）。 */
	const validateDirsFresh = () => {
		for (const [dir, expected] of [[topDir, topIdentity], [baseDir, baseIdentity]]) {
			const st = fs.lstatSync(dir);
			if (st.isSymbolicLink() || !st.isDirectory()) throw new SettingsAuditError("audit-dir-invalid");
			if (st.uid !== profileOwnerUid) throw new SettingsAuditError("audit-dir-owner");
			if ((st.mode & 0o077) !== 0) throw new SettingsAuditError("audit-dir-mode");
			if (!expected || st.dev !== expected.dev || st.ino !== expected.ino) throw new SettingsAuditError("audit-dir-identity-changed");
			const real = fs.realpathSync(dir);
			if (!(real === realProfile || real.startsWith(realProfile + sep))) throw new SettingsAuditError("audit-dir-escape");
		}
	};

	const pidAlive = (pid) => {
		if (!Number.isInteger(pid) || pid <= 0) return false;
		try {
			process.kill(pid, 0);
			return true;
		} catch (error) {
			return error?.code === "EPERM";
		}
	};

	const readLockInfo = () => {
		const st = fs.lstatSync(lockPath);
		if (st.isSymbolicLink() || !st.isFile()) return { st, bad: true, special: true };
		let parsed;
		try { parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")); } catch { parsed = null; }
		const pid = Number.isInteger(parsed?.pid) && parsed.pid > 0 ? parsed.pid : null;
		const token = typeof parsed?.token === "string" && parsed.token.length >= 8 ? parsed.token : "";
		return { st, pid, token, bad: pid === null };
	};

	const isStaleLockInfo = (info) => {
		if (!info || info.bad) return !info?.special && Date.now() - info.st.mtimeMs > 5000;
		if (pidAlive(info.pid)) return false;
		return true;
	};

	const acquireLock = () => {
		const started = Date.now();
		for (;;) {
			let fd = null;
			let identity = null;
			const token = crypto.randomBytes(16).toString("hex");
			try {
				fd = fs.openSync(lockPath, "wx", 0o600);
				const opened = fs.fstatSync(fd);
				identity = { dev: opened.dev, ino: opened.ino, token };
				try {
					fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }));
					fs.fsyncSync(fd);
				} finally {
					fs.closeSync(fd);
					fd = null;
				}
				const st = fs.lstatSync(lockPath);
				if (st.dev !== identity.dev || st.ino !== identity.ino) throw new Error("lock-replaced");
				return () => {
					try {
						const current = fs.lstatSync(lockPath);
						if (current.isSymbolicLink() || !current.isFile()) return;
						if (current.dev !== identity.dev || current.ino !== identity.ino) return;
						let parsed;
						try { parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")); } catch { return; }
						if (parsed?.token !== identity.token || parsed?.pid !== process.pid) return;
						const recheck = fs.lstatSync(lockPath);
						if (recheck.isSymbolicLink() || !recheck.isFile()) return;
						if (recheck.dev !== identity.dev || recheck.ino !== identity.ino) return;
						fs.unlinkSync(lockPath);
					} catch { /* lock already gone or no longer ours */ }
				};
			} catch (error) {
				if (fd !== null) {
					try { fs.closeSync(fd); } catch { /* ignore */ }
				}
				// 创建锁后写入/fsync/身份核验失败：按刚打开 fd 的 dev/ino 安全清理自己创建的锁，
				// 若路径已被他人替换则绝不 unlink。
				if (identity) {
					try {
						const current = fs.lstatSync(lockPath);
						if (current.dev === identity.dev && current.ino === identity.ino) fs.unlinkSync(lockPath);
					} catch { /* ignore */ }
				}
				if (error?.code !== "EEXIST") throw error;
				let info = null;
				try { info = readLockInfo(); } catch { /* disappeared */ }
				if (info?.special) throw new Error("lock-invalid");
				if (info && isStaleLockInfo(info)) {
					const stalePath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
					try {
						const before = fs.lstatSync(lockPath);
						if (before.dev !== info.st.dev || before.ino !== info.st.ino) continue;
						fs.renameSync(lockPath, stalePath);
						let moved;
						try { moved = JSON.parse(fs.readFileSync(stalePath, "utf8")); } catch { moved = null; }
						const stMoved = fs.lstatSync(stalePath);
						const sameOwner = stMoved.dev === info.st.dev && stMoved.ino === info.st.ino &&
							(info.bad
								? Date.now() - info.st.mtimeMs > 5000
								: (moved?.pid === info.pid && (info.token === "" || moved?.token === info.token)));
						if (sameOwner) {
							try { fs.unlinkSync(stalePath); } catch { /* ignore */ }
							continue;
						}
						// 不是观察到的那把旧锁：只尝试不覆盖目标的恢复（linkSync 独占创建）；
						// 恢复窗口内若已有新锁（EEXIST），保留隔离文件，绝不覆盖/删除他人新锁。
						try {
							fs.linkSync(stalePath, lockPath);
							try { fs.unlinkSync(stalePath); } catch { /* ignore */ }
						} catch { /* EEXIST 或恢复失败：隔离文件保留，他人锁不动 */ }
					} catch { /* raced; retry wait */ }
				}
				if (Date.now() - started > lockWaitMs) throw new Error("lock-timeout");
				sleepWait();
			}
		}
	};

	const readStore = () => {
		if (!fs.existsSync(filePath)) {
			// 文件消失绝不能当空存储重建（否则可能抹掉 pending/审计历史）。
			if (fileEverExisted) throw new SettingsAuditError("audit-missing");
			return { version: SETTINGS_AUDIT_VERSION, records: [], owners: {} };
		}
		let fileStat;
		try { fileStat = fs.lstatSync(filePath); } catch { throw new SettingsAuditError("audit-read-failed"); }
		if (fileStat.isSymbolicLink() || !fileStat.isFile()) throw new SettingsAuditError("audit-file-invalid");
		if (fileStat.uid !== profileOwnerUid) throw new SettingsAuditError("audit-file-owner");
		if ((fileStat.mode & 0o077) !== 0) throw new SettingsAuditError("audit-file-mode");
		try {
			const realFile = fs.realpathSync(filePath);
			if (!(realFile === baseDir || realFile.startsWith(baseDir + sep))) throw new SettingsAuditError("audit-file-escape");
		} catch (error) {
			if (error instanceof SettingsAuditError) throw error;
			throw new SettingsAuditError("audit-read-failed");
		}
		let text;
		try { text = fs.readFileSync(filePath, "utf8"); } catch { throw new SettingsAuditError("audit-read-failed"); }
		let parsed;
		try { parsed = JSON.parse(text); } catch { throw new SettingsAuditError("audit-corrupt"); }
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new SettingsAuditError("audit-corrupt");
		if (parsed.version !== SETTINGS_AUDIT_VERSION || !Array.isArray(parsed.records)) throw new SettingsAuditError("audit-corrupt");
		const records = [];
		for (const raw of parsed.records) {
			const clean = validRecord(raw);
			if (!clean) throw new SettingsAuditError("audit-corrupt");
			records.push(clean);
		}
		const owners = {};
		if (parsed.owners !== undefined) {
			if (parsed.owners === null || typeof parsed.owners !== "object" || Array.isArray(parsed.owners)) {
				throw new SettingsAuditError("audit-corrupt");
			}
			for (const [recordId, owner] of Object.entries(parsed.owners)) {
				if (typeof owner?.instanceId !== "string" || owner.instanceId.length < 8 || owner.instanceId.length > 64) continue;
				if (!Number.isInteger(owner?.pid) || owner.pid <= 0) continue;
				owners[recordId] = { pid: owner.pid, instanceId: owner.instanceId };
			}
		}
		return { version: SETTINGS_AUDIT_VERSION, records, owners };
	};

	const writeStore = (store) => {
		const tmp = join(baseDir, `.v1.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`);
		let fd = null;
		try {
			fd = fs.openSync(tmp, "wx", 0o600);
			fs.writeFileSync(fd, JSON.stringify(store));
			fs.fsyncSync(fd);
			fs.closeSync(fd);
			fd = null;
			if (fs.lstatSync(tmp).uid !== profileOwnerUid) fs.chownSync(tmp, profileOwnerUid, profileOwnerGid);
			fs.renameSync(tmp, filePath);
			if (fs.lstatSync(filePath).uid !== profileOwnerUid) fs.chownSync(filePath, profileOwnerUid, profileOwnerGid);
			fs.chmodSync(filePath, 0o600);
			const dirFd = fs.openSync(baseDir, "r");
			try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
			fileEverExisted = true;
		} catch (error) {
			if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
			try { fs.unlinkSync(tmp); } catch { /* ignore */ }
			throw new SettingsAuditError("audit-write-failed");
		}
	};

	const pruneStore = (store, currentMs) => {
		store.records = pruneRecords(store.records, currentMs);
		if (!store.owners || typeof store.owners !== "object" || Array.isArray(store.owners)) store.owners = {};
		const ids = new Set(store.records.map((record) => record.id));
		for (const recordId of Object.keys(store.owners)) {
			if (!ids.has(recordId)) delete store.owners[recordId];
		}
	};

	const withStore = (mutator) => {
		ensureAvailable();
		let release = null;
		try {
			release = acquireLock();
			validateDirsFresh();
			const store = readStore();
			const currentMs = nowMsOf(now);
			const before = JSON.stringify(store);
			const result = mutator(store, currentMs);
			pruneStore(store, currentMs);
			if (JSON.stringify(store) !== before || !fileEverExisted) writeStore(store);
			return result;
		} catch (error) {
			// 任何审计锁/读/写失败都关闭后续写（fail-closed）；调用方只看到稳定 audit-unavailable。
			fail(error?.reason ?? "audit-write-failed");
			throw error instanceof SettingsAuditError ? error : new SettingsAuditError("audit-unavailable");
		} finally {
			if (release) release();
		}
	};

	const ownerAlive = (owner) => {
		if (!owner || typeof owner.instanceId !== "string" || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
		if (ACTIVE_AUDIT_INSTANCES.has(`${owner.pid}:${owner.instanceId}`)) return true;
		if (owner.pid === process.pid) return false; // 同 pid 但非本进程活跃实例：崩溃/重启遗留
		return pidAlive(owner.pid);
	};

	const init = () => {
		if (!setup()) return false;
		try {
			withStore((store) => {
				let changed = false;
				for (const record of store.records) {
					if (record.result !== "pending") continue;
					const owner = store.owners?.[record.id];
					if (ownerAlive(owner)) continue; // 另一实例仍在执行：绝不改 unknown
					record.result = "unknown";
					record.reasonCode = "process-restart";
					if (store.owners) delete store.owners[record.id];
					changed = true;
				}
				if (!fileEverExisted) changed = true;
				return changed;
			});
			return true;
		} catch {
			return false;
		}
	};

	init();

	const recordTerminal = (entry) => {
		ensureAvailable();
		return withStore((store, currentMs) => {
			const record = buildRecord({ entry: { ...entry, result: entry?.result ?? "rejected" }, atMs: currentMs, id: crypto.randomUUID() });
			store.records.push(record);
			return record;
		});
	};

	const begin = (entry) => {
		ensureAvailable();
		let capacityFull = false;
		const record = withStore((store, currentMs) => {
			pruneStore(store, currentMs);
			// 500 条容量：活跃 pending 受保护不可淘汰；待审占位已满时拒绝新写（不删在途事务），
			// 已有 pending 仍可 finish（finish 不经过 begin）。
			const pendingCount = store.records.filter((item) => item.result === "pending").length;
			if (pendingCount >= SETTINGS_AUDIT_RETENTION.maxRecords) {
				capacityFull = true;
				return null;
			}
			const record = buildRecord({ entry: { ...entry, result: "pending" }, atMs: currentMs, id: crypto.randomUUID() });
			store.records.push(record);
			if (!store.owners) store.owners = {};
			store.owners[record.id] = { pid: process.pid, instanceId };
			return record;
		});
		if (capacityFull || !record) throw new SettingsAuditError("audit-capacity");
		return record;
	};

	const finish = (id, patch = {}) => {
		ensureAvailable();
		return withStore((store) => {
			const record = store.records.find((item) => item.id === id);
			if (!record) throw new SettingsAuditError("audit-record-missing");
			if (record.result !== "pending") throw new SettingsAuditError("audit-record-finalized");
			if (ALLOWED_RESULTS.has(patch.result) && patch.result !== "pending") record.result = patch.result;
			if (typeof patch.reasonCode === "string" && SAFE_REASON_CODE.test(patch.reasonCode)) record.reasonCode = patch.reasonCode;
			if (Number.isInteger(patch.revisionAfter) && patch.revisionAfter >= 0) record.revisionAfter = patch.revisionAfter;
			if (store.owners) delete store.owners[record.id];
			return record;
		});
	};

	const cleanup = () => {
		ensureAvailable();
		return withStore((store, currentMs) => {
			const before = store.records.length;
			pruneStore(store, currentMs);
			return before - store.records.length;
		});
	};

	/**
	 * T11 审计查询：锁内读/校验，稳定不透明游标绑定调用方/profile/epoch/过滤条件。
	 * 首次查询按追加顺序倒序冻结 UUID 向量（最多 500 条，不缓存详情）；后续按向量在锁内
	 * 重读最新终态，新增写不插队、finish 原位更新、已清理项跳过；快照 5 分钟/64 份。
	 */
	const query = ({
		limit = 50,
		cursor = null,
		ns = null,
		requestId = null,
		authContext = "",
	} = {}) => {
		if (!available) return { ok: false, status: 503, error: "audit-unavailable" };
		if (!Number.isInteger(limit) || limit < 1 || limit > 100) return { ok: false, status: 400, error: "invalid-limit" };
		if (ns !== null && (typeof ns !== "string" || !SAFE_NS.test(ns))) return { ok: false, status: 400, error: "invalid-ns" };
		if (requestId !== null && (typeof requestId !== "string" || !SAFE_REQUEST_ID.test(requestId))) {
			return { ok: false, status: 400, error: "invalid-request-id" };
		}
		const caller = crypto.createHash("sha256").update(String(authContext ?? "")).digest("hex");
		let decoded = null;
		if (cursor !== null && cursor !== undefined && cursor !== "") {
			const parsedCursor = decodeCursor(cursor);
			if (parsedCursor.status === "invalid") return { ok: false, status: 400, error: "invalid-cursor" };
			if (parsedCursor.status === "expired") return { ok: false, status: 410, error: "cursor-expired" };
			decoded = parsedCursor.payload;
			if (decoded.ns !== ns || decoded.requestId !== requestId) {
				return { ok: false, status: 400, error: "invalid-cursor" };
			}
			const snap = querySnapshots.get(decoded.sid);
			if (!snap) return { ok: false, status: 410, error: "cursor-expired" };
			if (snap.caller !== caller || snap.ns !== ns || snap.requestId !== requestId) {
				return { ok: false, status: 400, error: "invalid-cursor" };
			}
		}
		try {
			return withStore((store, currentMs) => {
				pruneQuerySnapshots(currentMs);
				const cutoff = currentMs - SETTINGS_AUDIT_RETENTION.maxDays * 24 * 60 * 60 * 1000;
				const futureLimit = currentMs + 5 * 60 * 1000;
				const visible = (record) => {
					const at = Date.parse(record.at);
					return Number.isFinite(at) && at >= cutoff && at <= futureLimit;
				};
				const byId = new Map(store.records.map((record) => [record.id, record]));
				const consume = (ids, start) => {
					const items = [];
					let index = start;
					for (; index < ids.length && items.length < limit; index += 1) {
						const record = byId.get(ids[index]);
						// 已清理/超出 90 天/未来异常记录跳过；不重新按当前数组位置或时间戳排序。
						if (!record || !visible(record)) continue;
						const item = publicAuditRecord(record);
						if (!item) continue;
						items.push(item);
					}
					return { items, nextIndex: index };
				};
				if (!decoded) {
					const ids = [];
					for (let index = store.records.length - 1; index >= 0 && ids.length < QUERY_MAX_ITEMS; index -= 1) {
						const record = store.records[index];
						if (!visible(record)) continue;
						if (ns !== null && record.ns !== ns) continue;
						if (requestId !== null && record.requestId !== requestId) continue;
						ids.push(record.id);
					}
					const first = consume(ids, 0);
					let nextCursor = null;
					if (first.nextIndex < ids.length) {
						while (querySnapshots.size >= QUERY_SNAPSHOT_MAX) {
							const oldest = querySnapshots.keys().next().value;
							if (oldest === undefined) break;
							querySnapshots.delete(oldest);
						}
						const sid = crypto.randomBytes(16).toString("hex");
						querySnapshots.set(sid, { atMs: currentMs, ids, caller, ns, requestId });
						nextCursor = encodeCursor({ v: 1, sid, pos: first.nextIndex, ns, requestId });
					}
					return {
						ok: true,
						status: 200,
						items: first.items,
						nextCursor,
						retention: { ...SETTINGS_AUDIT_RETENTION },
					};
				}
				const snap = querySnapshots.get(decoded.sid);
				if (!snap) return { ok: false, status: 410, error: "cursor-expired" };
				if (currentMs - snap.atMs > QUERY_SNAPSHOT_TTL_MS || decoded.pos >= snap.ids.length) {
					if (currentMs - snap.atMs > QUERY_SNAPSHOT_TTL_MS) querySnapshots.delete(decoded.sid);
					if (currentMs - snap.atMs > QUERY_SNAPSHOT_TTL_MS) return { ok: false, status: 410, error: "cursor-expired" };
				}
				if (decoded.pos >= snap.ids.length) {
					querySnapshots.delete(decoded.sid);
					return { ok: true, status: 200, items: [], nextCursor: null, retention: { ...SETTINGS_AUDIT_RETENTION } };
				}
				const page = consume(snap.ids, decoded.pos);
				let nextCursor = null;
				if (page.nextIndex < snap.ids.length) {
					nextCursor = encodeCursor({ v: 1, sid: decoded.sid, pos: page.nextIndex, ns, requestId });
				} else {
					querySnapshots.delete(decoded.sid);
				}
				return {
					ok: true,
					status: 200,
					items: page.items,
					nextCursor,
					retention: { ...SETTINGS_AUDIT_RETENTION },
				};
			});
		} catch {
			// 锁/读/校验失败：审计不可用（关闭后续写），绝不伪装空列表。
			return { ok: false, status: 503, error: "audit-unavailable" };
		}
	};

	const close = () => {
		ACTIVE_AUDIT_INSTANCES.delete(activeKey);
		querySnapshots.clear();
		if (available) fail("audit-closed");
	};

	return {
		status,
		begin,
		finish,
		record: recordTerminal,
		cleanup,
		query,
		close,
		get retention() { return { ...SETTINGS_AUDIT_RETENTION }; },
	};
}
