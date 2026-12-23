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
		super("settings audit unavailable");
		this.name = "SettingsAuditError";
		this.code = "audit-unavailable";
		this.reason = reason;
	}
}

export const settingsAuditPath = (profileDir) =>
	join(String(profileDir ?? ""), "mobile-remote", "settings-audit", "v1.json");

const SAFE_NS = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,199}$/;
const SAFE_REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;
const SAFE_PATH_SEGMENT = /^[A-Za-z0-9_.*-]{1,64}$/;
const SAFE_REASON_CODE = /^[a-z][a-z0-9-]{0,47}$/;
const ALLOWED_RESULTS = new Set(["pending", "applied", "rejected", "validation-failed", "conflict", "failed", "unknown"]);
const ALLOWED_ACTIONS = new Set(["set", "unset"]);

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
	const fresh = [];
	for (const record of records) {
		const time = Date.parse(record.at);
		if (!Number.isFinite(time)) continue;
		if (time < cutoff) continue;
		if (time > currentMs + 5 * 60 * 1000) continue; // 不接受明显未来时间
		fresh.push(record);
	}
	return fresh.slice(-SETTINGS_AUDIT_RETENTION.maxRecords);
};

const sleepWait = () => {
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
	} catch { /* fallback busy-ish */ }
};

/**
 * @param {{profileDir?: string, now?: () => Date|number|string, pluginRoot?: string, lockWaitMs?: number}} options
 */
export function createHostSettingsAuditStore({ profileDir = "", now = () => new Date(), pluginRoot = "", lockWaitMs = 1500 } = {}) {
	let available = false;
	let closedReason = "audit-profile-unavailable";
	let realProfile = "";
	let profileOwnerUid = -1;
	let profileOwnerGid = -1;
	let baseDir = "";
	let filePath = "";
	let lockPath = "";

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
		};
		try {
			const top = join(realProfile, "mobile-remote");
			ensurePrivateDir(top);
			baseDir = join(top, "settings-audit");
			ensurePrivateDir(baseDir);
			filePath = join(baseDir, "v1.json");
			lockPath = join(baseDir, "v1.json.lock");
			if (fs.existsSync(filePath)) {
				const st = fs.lstatSync(filePath);
				if (st.isSymbolicLink() || !st.isFile()) throw new Error("bad-file");
				if (st.uid !== profileOwnerUid) throw new Error("bad-owner");
				fs.chmodSync(filePath, 0o600);
			}
		} catch {
			return fail("audit-dir-invalid");
		}
		available = true;
		closedReason = "";
		return true;
	};

	const acquireLock = () => {
		const started = Date.now();
		for (;;) {
			try {
				const fd = fs.openSync(lockPath, "wx", 0o600);
				try {
					fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
					fs.fsyncSync(fd);
				} finally { fs.closeSync(fd); }
				return () => { try { fs.unlinkSync(lockPath); } catch { /* lock already gone */ } };
			} catch (error) {
				if (error?.code !== "EEXIST") throw error;
				let stale = false;
				try {
					const st = fs.lstatSync(lockPath);
					if (Date.now() - st.mtimeMs > 5000) {
						let pid = null;
						try { pid = JSON.parse(fs.readFileSync(lockPath, "utf8"))?.pid; } catch { /* ignore */ }
						if (!Number.isInteger(pid) || pid <= 0) stale = true;
						else {
							try { process.kill(pid, 0); } catch (killError) { if (killError?.code === "ESRCH") stale = true; }
						}
					}
				} catch { /* disappeared */ }
				if (stale) { try { fs.unlinkSync(lockPath); } catch { /* raced */ } continue; }
				if (Date.now() - started > lockWaitMs) throw new Error("lock-timeout");
				sleepWait();
			}
		}
	};

	const readStore = () => {
		if (!fs.existsSync(filePath)) return { version: SETTINGS_AUDIT_VERSION, records: [] };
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
		return { version: SETTINGS_AUDIT_VERSION, records };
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
			try {
				const dirFd = fs.openSync(baseDir, "r");
				try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
			} catch { /* directory fsync best-effort on platforms that allow it */ }
		} catch (error) {
			if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
			try { fs.unlinkSync(tmp); } catch { /* ignore */ }
			throw new SettingsAuditError("audit-write-failed");
		}
	};

	const withStore = (mutator) => {
		ensureAvailable();
		let release = null;
		try {
			release = acquireLock();
			const store = readStore();
			const currentMs = nowMsOf(now);
			const before = JSON.stringify(store);
			const result = mutator(store, currentMs);
			store.records = pruneRecords(store.records, currentMs);
			if (JSON.stringify(store) !== before || !fs.existsSync(filePath)) writeStore(store);
			return result;
		} catch (error) {
			// 任何审计锁/读/写失败都关闭后续写（fail-closed）；调用方只看到稳定 audit-unavailable。
			fail(error?.reason ?? "audit-write-failed");
			throw error instanceof SettingsAuditError ? error : new SettingsAuditError("audit-unavailable");
		} finally {
			if (release) release();
		}
	};

	const init = () => {
		if (!setup()) return false;
		try {
			withStore((store) => {
				let changed = false;
				for (const record of store.records) {
					if (record.result !== "pending") continue;
					record.result = "unknown";
					record.reasonCode = "process-restart";
					changed = true;
				}
				if (!fs.existsSync(filePath)) changed = true;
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
		return withStore((store, currentMs) => {
			const record = buildRecord({ entry: { ...entry, result: "pending" }, atMs: currentMs, id: crypto.randomUUID() });
			store.records.push(record);
			return record;
		});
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
			return record;
		});
	};

	return {
		status,
		begin,
		finish,
		record: recordTerminal,
		get retention() { return { ...SETTINGS_AUDIT_RETENTION }; },
	};
}
