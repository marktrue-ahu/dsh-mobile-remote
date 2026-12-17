// GitLab #233：会话文件浏览的「关联检出」根发现 + 根内安全浏览。
//
// 职责边界：
// - 从会话 cwd 出发，用宿主可信 Git 元数据发现该仓库的主检出与全部已登记
//   链接工作树（允许仓库外路径），产出不透明根 id 与展示名（不回传主机绝对路径）；
// - 根内目录列举 / 文件打开的路径守卫：URL 只解码一次、段级白名单、逐段
//   lstat 拒符号链接、基于目录句柄（`/proc/self/fd/N`）的原子遍历与回包前复验；
// - 不支持可靠句柄校验的平台不宣告、不开放新协议（调用方按 503 处理）。
//
// 信任边界：只信任宿主维护的 Git 管理数据；不声称抗拥有宿主任意写权限者。
// 根 id 是选择器而非授权令牌：不解码为路径，每次读取都从 session 重新发现/核验。
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync,
	readFileSync, readSync, readdirSync, readlinkSync, realpathSync, statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** 根 id 规范元组版本（改元组即换版本，旧 id 自动失效）。 */
export const FILE_ROOT_ID_VERSION = 1;
/** 能力位 `files.checkoutRoots` 的取值（存在即支持，App 要求 === 1）。 */
export const CHECKOUT_ROOTS_CAPABILITY = 1;

/** 单条 Git 命令 2s 超时 / 1MiB 输出上限；整轮发现总预算 6s；候选校验并发 ≤4。 */
export const ROOT_GIT_TIMEOUT_MS = 2000;
export const ROOT_GIT_OUTPUT_LIMIT = 1024 * 1024;
export const ROOT_DISCOVERY_BUDGET_MS = 6000;
export const ROOT_DISCOVERY_CONCURRENCY = 4;
/** 根内相对路径长度上限（防御异常超长 URL 参数）。 */
export const BROWSE_RELATIVE_PATH_MAX = 4096;

const PROC_FD_ROOT = "/proc/self/fd";
const LEGACY_WORKTREE_KEYS = new Set(["worktree", "HEAD", "branch", "detached", "bare", "locked", "prunable"]);

/** 新协议依赖 Linux procfs 句柄校验 + O_NOFOLLOW/O_DIRECTORY；其它平台 fail-closed。 */
export function checkoutRootsSupported({
	platform = process.platform,
	fsConstants = constants,
	exists = existsSync,
} = {}) {
	return platform === "linux"
		&& fsConstants?.O_NOFOLLOW !== undefined
		&& fsConstants?.O_DIRECTORY !== undefined
		&& exists(PROC_FD_ROOT);
}

/** 规范化 `files` 能力对象（bootstrap 与 SSE hello 共用同一个常量来源）。 */
export function filesCapabilityObject(base, { supported = checkoutRootsSupported() } = {}) {
	return supported ? { ...base, checkoutRoots: CHECKOUT_ROOTS_CAPABILITY } : { ...base };
}

/** 根展示名：basename + 过滤控制字符（C0 与 DEL）；空则退回根标记。 */
export function rootDisplayName(path) {
	const raw = basename(String(path ?? ""));
	// eslint-disable-next-line no-control-regex
	const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "");
	return cleaned === "" ? "/" : cleaned;
}

/**
 * 路径守卫（根内相对路径）。
 *
 * - URL 已由 URLSearchParams 解码一次；这里再拒绝「残余编码」的分隔符/点/百分号/
 *   控制字符（`%2e`、`%2f` 等），防止双重编码绕过；
 * - 禁止 NUL、绝对路径、盘符、UNC、反斜杠、冒号、空段、`.`/`..`；
 * - `.git` 段永远禁止（大小写与 Windows 尾点/空格别名一并拒绝）；
 * - 不先 normalize 消去危险段：按原始段校验后再逐段拼接。
 *
 * @returns {{ok: true, path: string, segments: string[]} | {ok: false, status: number, code: string}}
 */
export function validateBrowseRelativePath(raw, { allowEmpty = false } = {}) {
	const fail = { ok: false, status: 403, code: "path-outside-workspace" };
	if (typeof raw !== "string") return fail;
	if (raw === "") return allowEmpty ? { ok: true, path: "", segments: [] } : fail;
	if (raw.length > BROWSE_RELATIVE_PATH_MAX) return fail;
	if (raw.includes("\0")) return fail;
	if (raw.startsWith("/") || raw.startsWith("\\")) return fail;
	if (/^[A-Za-z]:/.test(raw)) return fail;
	if (raw.includes("\\")) return fail;
	if (hasResidualEncodedEscape(raw)) return fail;
	const segments = raw.split("/");
	for (const segment of segments) {
		if (segment === "" || segment === "." || segment === "..") return fail;
		if (segment.includes(":")) return fail;
		// 目录列举与路径两处共用：Windows 会忽略尾点/空格与大小写，一律按别名禁。
		if (isGitAliasName(segment)) return fail;
	}
	return { ok: true, path: raw, segments };
}

/** 名称是否为 `.git` 及其别名（大小写/尾点/空格）。 */
export function isGitAliasName(name) {
	return String(name).replace(/[ .]+$/g, "").toLowerCase() === ".git";
}

/** 解码一次后仍残留的 `%XX` 是否指向分隔符/点/百分号/控制字符。 */
function hasResidualEncodedEscape(text) {
	for (let index = 0; index + 2 < text.length; index += 1) {
		if (text[index] !== "%") continue;
		const hex = text.slice(index + 1, index + 3);
		if (!/^[0-9a-fA-F]{2}$/.test(hex)) continue;
		const code = Number.parseInt(hex, 16);
		if (code === 0x2f || code === 0x5c || code === 0x2e || code === 0x25 || code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

/** 根内真实路径是否落在根内（段边界，不用字符串前缀）。 */
export function isInsideRoot(rootReal, target) {
	const rel = relative(rootReal, target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** 根 id：base64url(SHA256(规范 JSON 元组))；不含分支/序号，当前根固定用保留字 `cwd`。 */
export function fileRootId({ sessionId, cwdReal, cwdDev, cwdIno, commonReal, rootReal, rootDev, rootIno, gitdir }) {
	const tuple = [
		"dsh-file-root",
		FILE_ROOT_ID_VERSION,
		String(sessionId),
		cwdReal, cwdDev, cwdIno,
		commonReal,
		rootReal, rootDev, rootIno,
		gitdir,
	];
	return createHash("sha256").update(JSON.stringify(tuple)).digest("base64url");
}

/** 对外 DTO 投影：绝不带主机绝对路径 / dev / ino / gitdir。 */
export function publicFileRoots(roots) {
	return (Array.isArray(roots) ? roots : []).map((root) => ({
		id: root.id,
		name: root.name,
		kind: root.kind,
		current: root.current === true,
		detached: root.detached === true,
		...(typeof root.branch === "string" && root.branch !== "" ? { branch: root.branch } : {}),
	}));
}

/** 清理宿主环境里的 Git 覆盖变量，避免把仓库重定向到别处（不绕过 safe.directory）。 */
export function cleanGitEnv(env = process.env) {
	const out = {};
	for (const [key, value] of Object.entries(env ?? {})) {
		if (value === undefined) continue;
		if (key === "GIT_DIR" || key === "GIT_WORK_TREE" || key === "GIT_COMMON_DIR" || key === "GIT_INDEX_FILE"
			|| key === "GIT_OBJECT_DIRECTORY" || key === "GIT_ALTERNATE_OBJECT_DIRECTORIES"
			|| key === "GIT_CONFIG" || key === "GIT_CONFIG_PARAMETERS" || key === "GIT_CONFIG_COUNT"
			|| key === "GIT_TRACE" || key === "GIT_TRACE2" || key === "GIT_TRACE2_EVENT" || key === "GIT_TRACE2_PERF"
			|| key === "GIT_CEILING_DIRECTORIES" || key === "GIT_DISCOVERY_ACROSS_FILESYSTEM") continue;
		if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key) || /^GIT_TRACE2?_/.test(key)) continue;
		out[key] = value;
	}
	out.GIT_TERMINAL_PROMPT = "0";
	out.GCM_INTERACTIVE = "never";
	out.GIT_OPTIONAL_LOCKS = "0";
	out.GIT_PAGER = "cat";
	out.PAGER = "cat";
	return out;
}

/** 只去掉 Git 输出末尾的一个换行（不 trim 路径里的空格/换行）。 */
function stripTrailingNewline(text) {
	return String(text ?? "").replace(/\r?\n$/, "");
}

/**
 * 运行一条只读 Git 命令（固定参数、shell:false、清理环境、禁 fsmonitor/可选锁/pager）。
 * 返回值分类：`ok` / `aborted` / `timeout` / `limit`（均 transient）/ `failed`（非零退出等）。
 */
export function runTrustedGit(args, {
	cwd,
	timeoutMs = ROOT_GIT_TIMEOUT_MS,
	maxBytes = ROOT_GIT_OUTPUT_LIMIT,
	signal,
	env = process.env,
	execFileImpl = execFile,
} = {}) {
	return new Promise((resolvePromise) => {
		if (signal?.aborted) {
			resolvePromise({ ok: false, transient: true, reason: "aborted" });
			return;
		}
		const fullArgs = [
			"--no-pager",
			"-c", "core.fsmonitor=false",
			"-c", "core.quotepath=false",
			"--no-optional-locks",
			...args,
		];
		let settled = false;
		const finish = (result) => {
			if (settled) return;
			settled = true;
			resolvePromise(result);
		};
		let child;
		try {
			child = execFileImpl("git", fullArgs, {
				cwd,
				env: cleanGitEnv(env),
				shell: false,
				windowsHide: true,
				encoding: "utf8",
				timeout: Math.max(1, Math.trunc(timeoutMs)),
				killSignal: "SIGKILL",
				maxBuffer: Math.max(1024, Math.trunc(maxBytes)),
				...(signal ? { signal } : {}),
			}, (error, stdout) => {
				if (!error) {
					finish({ ok: true, stdout: String(stdout ?? "") });
					return;
				}
				const name = String(error?.name ?? "");
				const code = String(error?.code ?? "");
				if (name === "AbortError" || code === "ABORT_ERR") {
					finish({ ok: false, transient: true, reason: "aborted" });
					return;
				}
				if (error?.killed === true || code === "ETIMEDOUT") {
					finish({ ok: false, transient: true, reason: "timeout" });
					return;
				}
				if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
					finish({ ok: false, transient: true, reason: "limit" });
					return;
				}
				// 非零退出（非 Git 仓库/裸仓/ dubios ownership/缺 git 等）按不可用处理；
				// 绝不把 Git stderr 回传或写日志（可能含主机路径）。
				finish({ ok: false, transient: false, reason: code === "ENOENT" ? "missing" : "failed" });
			});
		} catch {
			finish({ ok: false, transient: false, reason: "failed" });
			return;
		}
		// 极端情况下子进程事件未触发（注入实现）：仍由 execFile 回调收口；无需轮询。
		void child;
	});
}

/**
 * 严格解析 `git worktree list --porcelain -z`。
 *
 * 字段 NUL 结尾、空字段分记录；末字段之后必须还有记录分隔 NUL（`\0\0` 结尾）。
 * 首字段必须为 `worktree <路径>`；已知字段之外的键、重复 worktree/branch、截断、
 * 非法 UTF-8 替换字符一律判为畸形（整轮发现失败，只保留会话目录）。
 *
 * @returns {{ok: true, records: Array<{path: string, branch?: string, detached: boolean, bare: boolean, locked: boolean, prunable: boolean, isMain: boolean}>} | {ok: false}}
 */
export function parseWorktreePorcelainZ(stdout) {
	const bad = { ok: false };
	if (typeof stdout !== "string" || stdout === "") return bad;
	if (!stdout.endsWith("\0")) return bad;
	if (stdout.includes("\uFFFD")) return bad; // 严格解码失败（替换字符）
	const tokens = stdout.slice(0, -1).split("\0");
	if (tokens.length < 2 || tokens[tokens.length - 1] !== "") return bad;
	const groups = [];
	let current = [];
	for (const token of tokens) {
		if (token === "") {
			if (current.length === 0) return bad; // 连续空记录
			groups.push(current);
			current = [];
			continue;
		}
		current.push(token);
	}
	if (current.length > 0) return bad; // 末记录未以空字段收尾（截断）
	if (groups.length === 0) return bad;
	const records = [];
	for (let index = 0; index < groups.length; index += 1) {
		const fields = groups[index];
		const record = {
			path: "", branch: undefined, detached: false, bare: false, locked: false, prunable: false,
			isMain: index === 0,
		};
		let sawWorktree = false;
		let sawHead = false;
		let sawBranch = false;
		for (const field of fields) {
			const space = field.indexOf(" ");
			const key = space < 0 ? field : field.slice(0, space);
			const value = space < 0 ? "" : field.slice(space + 1);
			if (!LEGACY_WORKTREE_KEYS.has(key)) return bad;
			if (key === "worktree") {
				if (sawWorktree || value === "") return bad;
				sawWorktree = true;
				record.path = value;
			} else if (key === "HEAD") {
				if (sawHead || value === "") return bad;
				sawHead = true;
			} else if (key === "branch") {
				if (sawBranch || value === "") return bad;
				sawBranch = true;
				if (!value.startsWith("refs/heads/")) return bad;
				const short = value.slice("refs/heads/".length);
				if (short === "" || short.includes("\0")) return bad;
				record.branch = short;
			} else if (key === "detached") {
				if (value !== "" || record.detached) return bad;
				record.detached = true;
			} else if (key === "bare") {
				if (value !== "") return bad;
				record.bare = true;
			} else if (key === "locked") {
				record.locked = true;
			} else if (key === "prunable") {
				record.prunable = true;
			}
		}
		if (!sawWorktree) return bad;
		if (record.branch !== undefined && record.detached) return bad;
		records.push(record);
	}
	return { ok: true, records };
}

function gitErrorResult(reason) {
	return { ok: false, transient: reason?.transient === true, reason: reason?.reason ?? "failed" };
}

/** 带总预算与并发上限的 Git 命令执行器（取消/超时终止子进程）。 */
function createGitExecutor({ cwdReal, deadline, timeoutMs, maxBytes, signal, execFileImpl, env, concurrency, now }) {
	let active = 0;
	const waiters = [];
	const acquire = async () => {
		if (active < concurrency) {
			active += 1;
			return true;
		}
		await new Promise((resolveWait) => {
			waiters.push(resolveWait);
		});
		return true;
	};
	const release = () => {
		const next = waiters.shift();
		if (next) next();
		else active -= 1;
	};
	const runIn = async (cwd, args) => {
		if (signal?.aborted) return { ok: false, transient: true, reason: "aborted" };
		const remaining = deadline - now();
		if (remaining <= 0) return { ok: false, transient: true, reason: "timeout" };
		const acquired = await acquire();
		if (!acquired) return { ok: false, transient: true, reason: "aborted" };
		try {
			if (signal?.aborted) return { ok: false, transient: true, reason: "aborted" };
			const left = deadline - now();
			if (left <= 0) return { ok: false, transient: true, reason: "timeout" };
			return await runTrustedGit(args, {
				cwd,
				timeoutMs: Math.min(timeoutMs, left),
				maxBytes,
				signal,
				env,
				execFileImpl,
			});
		} finally {
			release();
		}
	};
	return runIn;
}

/** 读一个 `.git` 重定向文件/链接（`gitdir: <path>`），严格解析、拒符号链接与截断。 */
function readGitdirPointer(filePath) {
	let st;
	try { st = lstatSync(filePath); } catch { return { ok: false }; }
	if (!st.isFile() || st.isSymbolicLink()) return { ok: false };
	let text;
	try { text = readFileSync(filePath, "utf8"); } catch { return { ok: false }; }
	if (text.length > 8192) return { ok: false };
	const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(text);
	if (!match) return { ok: false };
	const raw = match[1];
	if (raw === "" || raw.includes("\0")) return { ok: false };
	return { ok: true, path: raw };
}

/**
 * 读 `<common>/worktrees/<id>/gitdir` 回指文件：内容是**裸路径**（无 `gitdir: ` 前缀）
 * + 一个终止换行；同样拒绝符号链接/截断/超长。
 */
function readBackPointer(filePath) {
	let st;
	try { st = lstatSync(filePath); } catch { return { ok: false }; }
	if (!st.isFile() || st.isSymbolicLink() || st.size > 8192) return { ok: false };
	let text;
	try { text = readFileSync(filePath, "utf8"); } catch { return { ok: false }; }
	const raw = text.replace(/\r?\n$/, "");
	if (raw === "" || raw.includes("\0")) return { ok: false };
	return { ok: true, path: raw };
}

/** 验证 linked/main 检出的 `.git` 元数据：拒伪登记、子目录冒充与元数据链接重定向。 */
function verifyCheckoutMetadata(candidateReal, commonReal, kind) {
	try {
		if (kind === "main") {
			const gitPath = join(candidateReal, ".git");
			const st = lstatSync(gitPath);
			if (!st.isDirectory() || st.isSymbolicLink()) return { ok: false };
			if (realpathSync(gitPath) !== commonReal) return { ok: false };
			return { ok: true, gitdir: commonReal };
		}
		const gitFile = join(candidateReal, ".git");
		const gitFileStat = lstatSync(gitFile);
		if (!gitFileStat.isFile() || gitFileStat.isSymbolicLink()) return { ok: false };
		const pointer = readGitdirPointer(gitFile);
		if (!pointer.ok) return { ok: false };
		const gitdirLex = isAbsolute(pointer.path) ? resolve(pointer.path) : resolve(candidateReal, pointer.path);
		let gitdirLstat;
		try { gitdirLstat = lstatSync(gitdirLex); } catch { return { ok: false }; }
		if (!gitdirLstat.isDirectory() || gitdirLstat.isSymbolicLink()) return { ok: false };
		let gitdirReal;
		try { gitdirReal = realpathSync(gitdirLex); } catch { return { ok: false }; }
		if (gitdirReal !== gitdirLex) return { ok: false };
		const worktreesDir = join(commonReal, "worktrees");
		if (dirname(gitdirReal) !== worktreesDir) return { ok: false };
		if (basename(gitdirReal) === "" || basename(gitdirReal) === "." || basename(gitdirReal) === "..") return { ok: false };
		const back = readBackPointer(join(gitdirReal, "gitdir"));
		if (!back.ok) return { ok: false };
		const backLex = isAbsolute(back.path) ? resolve(back.path) : resolve(gitdirReal, back.path);
		const expected = join(candidateReal, ".git");
		if (backLex !== expected) return { ok: false };
		let backReal;
		try { backReal = realpathSync(backLex); } catch { return { ok: false }; }
		if (backReal !== expected) return { ok: false };
		return { ok: true, gitdir: gitdirReal };
	} catch {
		return { ok: false };
	}
}

/** 候选根的文件系统前置校验（真实目录、非根末端符号链接、可读可遍历、身份）。 */
function statCandidateRoot(rawPath) {
	if (typeof rawPath !== "string" || rawPath === "" || rawPath.includes("\0") || !isAbsolute(rawPath)) return { ok: false };
	let rawStat;
	try { rawStat = lstatSync(rawPath); } catch { return { ok: false }; }
	// 根末端是符号链接一律拒绝（防止换向）；中间祖先符号链接按 realpath 归一后作真实根。
	if (rawStat.isSymbolicLink() || !rawStat.isDirectory()) return { ok: false };
	let realPath;
	try { realPath = realpathSync(rawPath); } catch { return { ok: false }; }
	let realStat;
	try { realStat = statSync(realPath); } catch { return { ok: false }; }
	if (!realStat.isDirectory()) return { ok: false };
	try { accessSync(realPath, constants.R_OK | constants.X_OK); } catch { return { ok: false }; }
	return { ok: true, rawPath, realPath, dev: realStat.dev, ino: realStat.ino };
}

function createSemaphore(limit) {
	let active = 0;
	const waiters = [];
	return async (task) => {
		if (active >= limit) await new Promise((done) => waiters.push(done));
		active += 1;
		try {
			return await task();
		} finally {
			active -= 1;
			const next = waiters.shift();
			if (next) next();
		}
	};
}

/**
 * 发现关联检出根。
 *
 * 返回 `{ok:true, cwdRoot, roots}`（roots 含 cwd 根，按 cwd→不同主根→其它 Git 顺序）；
 * 非 Git / 裸仓 / 元数据畸形等**非临时**失败只返回 cwd 根（不报错）；
 * 超时/取消/输出上限等**临时**失败返回 `{ok:false, transient:true, cwdRoot}`：
 * 列表端点退回只列 cwd，显式请求其它根由调用方回 503 `file-roots-unavailable`。
 *
 * `targetId` 非空时只做「目标 + 当前」全量核验（不逐根启动 Git）。
 */
export async function discoverCheckoutRoots(options = {}) {
	const { signal } = options;
	// 直接注入依赖（测试/特殊调用）不共享；路由默认调用按「会话 + cwd 身份 + 目标」
	// 合并同一轮在途发现（同轮共享一次 Git 探测，不缓存已完成结果，避免过期列表授权）。
	const shareable = options.execFileImpl === undefined && options.env === undefined && options.now === undefined;
	if (!shareable) return runCheckoutRootsDiscovery({ ...options, signal });
	if (signal?.aborted) return runCheckoutRootsDiscovery({ ...options, signal });
	const key = JSON.stringify([
		options.sessionId ?? "", options.cwdReal ?? "", options.cwdDev ?? null, options.cwdIno ?? null,
		options.targetId ?? "", options.timeoutMs ?? ROOT_GIT_TIMEOUT_MS, options.maxBytes ?? ROOT_GIT_OUTPUT_LIMIT,
		options.budgetMs ?? ROOT_DISCOVERY_BUDGET_MS, options.concurrency ?? ROOT_DISCOVERY_CONCURRENCY,
	]);
	let entry = sharedDiscoveries.get(key);
	if (!entry) {
		const controller = new AbortController();
		entry = { key, controller, waiters: 0, done: false, promise: null };
		entry.promise = runCheckoutRootsDiscovery({ ...options, signal: controller.signal }).finally(() => {
			entry.done = true;
			if (sharedDiscoveries.get(key) === entry) sharedDiscoveries.delete(key);
		});
		// 避免无等待者的清理链产生未处理拒绝（调用方各自 await 原 promise）。
		entry.promise.catch(() => {});
		sharedDiscoveries.set(key, entry);
	}
	entry.waiters += 1;
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		entry.waiters -= 1;
		if (signal) signal.removeEventListener("abort", onAbort);
		// 全部等待者都已取消：摘除本轮在途条目并终止子进程；后续新请求另起一轮。
		if (entry.waiters <= 0 && !entry.done) {
			if (sharedDiscoveries.get(entry.key) === entry) sharedDiscoveries.delete(entry.key);
			entry.controller.abort();
		}
	};
	const onAbort = () => release();
	if (signal) signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await entry.promise;
	} finally {
		release();
	}
}

const sharedDiscoveries = new Map();

async function runCheckoutRootsDiscovery({
	sessionId,
	cwdReal,
	cwdDev,
	cwdIno,
	targetId = "",
	execFileImpl = execFile,
	env = process.env,
	timeoutMs = ROOT_GIT_TIMEOUT_MS,
	maxBytes = ROOT_GIT_OUTPUT_LIMIT,
	budgetMs = ROOT_DISCOVERY_BUDGET_MS,
	concurrency = ROOT_DISCOVERY_CONCURRENCY,
	signal,
	now = Date.now,
} = {}) {
	const cwdRoot = {
		id: "cwd",
		name: rootDisplayName(cwdReal),
		kind: "cwd",
		current: true,
		detached: false,
		realPath: cwdReal,
		dev: cwdDev,
		ino: cwdIno,
	};
	const onlyCwd = (extra = {}) => ({ ok: true, cwdRoot, roots: [cwdRoot], ...extra });
	const transientFail = { ok: false, transient: true, cwdRoot, roots: [cwdRoot] };
	const deadline = now() + Math.max(1, budgetMs);
	const runIn = createGitExecutor({
		cwdReal, deadline, timeoutMs, maxBytes, signal, execFileImpl, env, concurrency, now,
	});

	// 1) 当前 checkout top + common dir（来自会话 cwd 的宿主可信只读探测）。
	const topProbe = await runIn(cwdReal, ["rev-parse", "--show-toplevel"]);
	if (!topProbe.ok) return topProbe.transient ? transientFail : onlyCwd();
	const topOut = stripTrailingNewline(topProbe.stdout);
	if (topOut === "" || topOut.includes("\0") || !isAbsolute(topOut)) return onlyCwd();
	let topReal;
	try { topReal = realpathSync(topOut); } catch { return onlyCwd(); }
	try {
		const st = statSync(topReal);
		if (!st.isDirectory()) return onlyCwd();
		accessSync(topReal, constants.R_OK | constants.X_OK);
	} catch {
		return onlyCwd();
	}
	if (resolve(topOut) !== topReal) return onlyCwd();

	const commonProbe = await runIn(cwdReal, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	if (!commonProbe.ok) return commonProbe.transient ? transientFail : onlyCwd();
	const commonOut = stripTrailingNewline(commonProbe.stdout);
	if (commonOut === "" || commonOut.includes("\0") || !isAbsolute(commonOut)) return onlyCwd();
	let commonReal;
	try {
		commonReal = realpathSync(commonOut);
		if (!statSync(commonReal).isDirectory()) return onlyCwd();
	} catch {
		return onlyCwd();
	}
	if (resolve(commonOut) !== commonReal) return onlyCwd();

	// 2) 工作树登记表（严格 NUL 记录解析；任何畸形都只保留 cwd）。
	const listProbe = await runIn(cwdReal, ["worktree", "list", "--porcelain", "-z"]);
	if (!listProbe.ok) return listProbe.transient ? transientFail : onlyCwd();
	const parsed = parseWorktreePorcelainZ(listProbe.stdout);
	if (!parsed.ok) return onlyCwd();

	// 3) 廉价候选：只做 fs/元数据校验（不逐根跑 Git）；记录当前 checkout 对应项。
	const candidates = [];
	let currentRecord = null;
	for (const record of parsed.records) {
		if (record.bare || record.prunable) continue;
		const statInfo = statCandidateRoot(record.path);
		if (!statInfo.ok) continue;
		const kind = record.isMain ? "main" : "linked";
		const metadata = verifyCheckoutMetadata(statInfo.realPath, commonReal, kind);
		if (!metadata.ok) continue;
		const candidate = {
			...statInfo,
			kind,
			branch: record.detached ? undefined : record.branch,
			detached: record.detached === true,
			locked: record.locked === true,
			gitdir: metadata.gitdir,
			id: fileRootId({
				sessionId,
				cwdReal, cwdDev, cwdIno,
				commonReal,
				rootReal: statInfo.realPath,
				rootDev: statInfo.dev,
				rootIno: statInfo.ino,
				gitdir: metadata.gitdir,
			}),
			name: rootDisplayName(record.path),
		};
		candidates.push(candidate);
		if (statInfo.realPath === topReal) currentRecord = candidate;
	}
	// 当前 checkout top 必须在登记表中有匹配项，否则整轮发现不采信。
	if (!currentRecord) return onlyCwd();
	// 当前根（cwd）沿用所在检出的分支/游离信息。
	cwdRoot.branch = currentRecord.branch;
	cwdRoot.detached = currentRecord.detached;

	const targetMode = typeof targetId === "string" && targetId !== "" && targetId !== "cwd";
	if (targetMode) {
		const target = candidates.find((candidate) => candidate.id === targetId);
		if (!target) return onlyCwd({ notFound: true });
		const probe = await verifyCandidateWithGit(runIn, target, commonReal);
		if (!probe.ok) return probe.transient ? transientFail : onlyCwd({ notFound: true });
		// 目标根与当前 checkout 的登记/元数据已在上面核验；返回 cwd + 目标（不回传其它根）。
		const roots = [cwdRoot];
		if (target.realPath !== cwdReal) roots.push(candidateToRoot(target));
		return { ok: true, cwdRoot, roots };
	}

	// 4) 全量校验候选根（并发 ≤4，受总预算约束）；任一时间受限失败视为整轮临时失败。
	const verifyAll = createSemaphore(Math.max(1, Math.min(concurrency, ROOT_DISCOVERY_CONCURRENCY)));
	const outcomes = await Promise.all(candidates.map((candidate) => verifyAll(async () => {
		const result = await verifyCandidateWithGit(runIn, candidate, commonReal);
		return { candidate, result };
	})));
	let transient = false;
	const verified = [];
	for (const { candidate, result } of outcomes) {
		if (!result.ok) {
			if (result.transient) transient = true;
			continue;
		}
		verified.push(candidate);
	}
	if (transient) return transientFail;
	const roots = [cwdRoot];
	const seenIdentities = new Set([`${cwdDev}:${cwdIno}`]);
	for (const candidate of verified) {
		if (candidate.realPath === cwdReal) continue; // cwd 本身是检出根/链接根时不重复
		const identity = `${candidate.dev}:${candidate.ino}`;
		if (seenIdentities.has(identity)) continue; // 按真实路径/目录身份去重（合并首见分支信息）
		seenIdentities.add(identity);
		roots.push(candidateToRoot(candidate));
	}
	return { ok: true, cwdRoot, roots };
}

function candidateToRoot(candidate) {
	return {
		id: candidate.id,
		name: candidate.name,
		kind: candidate.kind,
		current: false,
		detached: candidate.detached === true,
		...(candidate.branch ? { branch: candidate.branch } : {}),
		realPath: candidate.realPath,
		dev: candidate.dev,
		ino: candidate.ino,
		gitdir: candidate.gitdir,
	};
}

/** 从候选目录重查 show-toplevel 与 common-dir（必须与发现时一致）。 */
async function verifyCandidateWithGit(runIn, candidate, commonReal) {
	const topProbe = await runIn(candidate.realPath, ["rev-parse", "--show-toplevel"]);
	if (!topProbe.ok) return gitErrorResult(topProbe);
	const topOut = stripTrailingNewline(topProbe.stdout);
	if (topOut === "" || topOut.includes("\0") || !isAbsolute(topOut)) return { ok: false, transient: false };
	let topReal;
	try { topReal = realpathSync(topOut); } catch { return { ok: false, transient: false }; }
	if (resolve(topOut) !== candidate.realPath || topReal !== candidate.realPath) return { ok: false, transient: false };
	const commonProbe = await runIn(candidate.realPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	if (!commonProbe.ok) return gitErrorResult(commonProbe);
	const commonOut = stripTrailingNewline(commonProbe.stdout);
	if (commonOut === "" || commonOut.includes("\0") || !isAbsolute(commonOut)) return { ok: false, transient: false };
	let real;
	try { real = realpathSync(commonOut); } catch { return { ok: false, transient: false }; }
	if (resolve(commonOut) !== commonReal || real !== commonReal) return { ok: false, transient: false };
	// 复核候选身份（目录未在探测期间被替换）。
	const statInfo = statCandidateRoot(candidate.realPath);
	if (!statInfo.ok || statInfo.dev !== candidate.dev || statInfo.ino !== candidate.ino) return { ok: false, transient: false };
	return { ok: true };
}

// ── 根内安全浏览（句柄绑定遍历）────────────────────────────────────────────

function failure(status, code) {
	return { ok: false, status, code };
}

function openRootDirectory(root, { fsConstants = constants } = {}) {
	const rootReal = root?.realPath;
	if (typeof rootReal !== "string" || !isAbsolute(rootReal)) return failure(503, "file-roots-unavailable");
	let fd = null;
	let handedOver = false;
	try {
		const before = lstatSync(rootReal);
		if (before.isSymbolicLink() || !before.isDirectory()) return failure(403, "path-outside-workspace");
		fd = openSync(rootReal, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
		const stat = fstatSync(fd);
		if (!stat.isDirectory()) return failure(403, "path-outside-workspace");
		if (stat.dev !== before.dev || stat.ino !== before.ino) return failure(403, "path-outside-workspace");
		if (typeof root.dev === "number" && typeof root.ino === "number"
			&& (stat.dev !== root.dev || stat.ino !== root.ino)) return failure(403, "path-outside-workspace");
		const actual = procReadlink(fd);
		if (actual !== rootReal) return failure(403, "path-outside-workspace");
		handedOver = true;
		return { ok: true, fd, stat };
	} catch (err) {
		const code = err?.code;
		if (code === "ELOOP" || code === "ENOTDIR") return failure(403, "path-outside-workspace");
		if (code === "EACCES" || code === "EPERM") return failure(403, "path-outside-workspace");
		return failure(404, "workspace-not-found");
	} finally {
		if (!handedOver && fd !== null) closeQuietly(fd);
	}
}

function procReadlink(fd) {
	const raw = readlinkSync(`${PROC_FD_ROOT}/${fd}`);
	const text = String(raw ?? "");
	if (text.endsWith(" (deleted)")) return "";
	return text;
}

function closeQuietly(fd) {
	try { closeSync(fd); } catch {}
}

/**
 * 沿根内相对段逐段打开并校验目录句柄。
 *
 * 每段用 `lstat`（不跟随符号链接）+ `O_NOFOLLOW|O_DIRECTORY` 打开，再核对：
 * 打开后 fstat 身份与 lstat 一致、proc 实际路径等于预期规范路径且在根内、无 `.git` 段。
 * 任一段失败/换向/无法验证即 fail-closed；返回的 dirFd 由调用方关闭。
 */
function openBoundDirectory(root, segments, dirErrorCode = "directory-not-found") {
	const opened = openRootDirectory(root);
	if (!opened.ok) return opened;
	let currentFd = opened.fd;
	let handedOver = false;
	let parentStat = opened.stat;
	try {
		let expectedPath = root.realPath;
		for (const segment of segments) {
			const childPath = `${PROC_FD_ROOT}/${currentFd}/${segment}`;
			let childStat;
			try {
				childStat = lstatSync(childPath);
			} catch (err) {
				if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
					return failure(404, dirErrorCode);
				}
				if (err?.code === "EACCES" || err?.code === "EPERM") return failure(403, "path-outside-workspace");
				return failure(403, "path-outside-workspace");
			}
			if (childStat.isSymbolicLink()) return failure(403, "path-outside-workspace");
			if (!childStat.isDirectory()) {
				// 中间段不是目录：目录接口按 400；文件接口由调用方统一 404。
				return { ...failure(400, "not-a-directory"), notDirectory: true, missing: false };
			}
			let childFd = null;
			try {
				childFd = openSync(
					childPath,
					constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
				);
				const stat = fstatSync(childFd);
				if (!stat.isDirectory()) {
					return failure(403, "path-outside-workspace");
				}
				if (stat.dev !== childStat.dev || stat.ino !== childStat.ino) {
					return failure(403, "path-outside-workspace");
				}
				const actual = procReadlink(childFd);
				const expected = join(expectedPath, segment);
				if (actual !== expected || !isInsideRoot(root.realPath, actual)) {
					return failure(403, "path-outside-workspace");
				}
				const rel = relative(root.realPath, actual);
				if (rel.split(sep).some((part) => part !== "" && isGitAliasName(part))) {
					return failure(403, "path-outside-workspace");
				}
				// 打开后复验父目录句柄身份仍一致（防止并发换链重置整条路径）。
				const again = fstatSync(currentFd);
				if (again.dev !== parentStat.dev || again.ino !== parentStat.ino) {
					return failure(403, "path-outside-workspace");
				}
				closeQuietly(currentFd);
				currentFd = childFd;
				childFd = null; // 所有权移交 currentFd（finally 负责失败时关闭）
				parentStat = stat;
				expectedPath = expected;
			} catch (err) {
				const code = err?.code;
				if (code === "ELOOP" || code === "EACCES" || code === "EPERM") {
					return failure(403, "path-outside-workspace");
				}
				if (code === "ENOENT") return failure(404, dirErrorCode);
				if (code === "ENOTDIR") return { ...failure(400, "not-a-directory"), notDirectory: true };
				return failure(403, "path-outside-workspace");
			} finally {
				if (childFd !== null) closeQuietly(childFd);
			}
		}
		handedOver = true;
		return { ok: true, fd: currentFd, stat: parentStat, expectedPath };
	} catch {
		return failure(403, "path-outside-workspace");
	} finally {
		if (!handedOver) closeQuietly(currentFd);
	}
}

/**
 * 列举根内目录（句柄绑定 + 子项 nofollow + 回包前身份复验）。
 *
 * 返回根相对 `path` 与 `parent`（顶层 parent=null）、`dirs`/`files`/`fileEntries`
 * （字段/排序/过滤与 `/directories` 一致）；不返回任何主机绝对路径。
 */
export function listBrowseDirectory({ root, relativePath, includeHidden = false, dirErrorCode = "directory-not-found" } = {}) {
	const validated = validateBrowseRelativePath(relativePath, { allowEmpty: true });
	if (!validated.ok) return validated;
	const bound = openBoundDirectory(root, validated.segments, dirErrorCode);
	if (!bound.ok) {
		if (bound.notDirectory && dirErrorCode !== "directory-not-found") return failure(404, dirErrorCode);
		if (bound.notDirectory) return failure(400, "not-a-directory");
		return bound;
	}
	const dirFd = bound.fd;
	try {
		let entries;
		try {
			entries = readdirSync(`${PROC_FD_ROOT}/${dirFd}`, { withFileTypes: true });
		} catch {
			return failure(404, dirErrorCode);
		}
		const dirs = [];
		const files = [];
		const fileEntries = [];
		for (const entry of entries) {
			const name = String(entry.name ?? "");
			if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")) continue;
			if (isGitAliasName(name)) continue;
			if (!includeHidden && name.startsWith(".")) continue;
			const childPath = `${PROC_FD_ROOT}/${dirFd}/${name}`;
			// 不跟随符号链接：lstat 判断类型；符号链接与未知类型一律不列出。
			let st;
			try { st = lstatSync(childPath); } catch { continue; }
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) {
				dirs.push(name);
			} else if (st.isFile()) {
				files.push(name);
				fileEntries.push({
					name,
					size: st.size,
					mtimeMs: st.mtimeMs,
					mime: mimeOfName(name),
				});
			}
		}
		dirs.sort((a, b) => a.localeCompare(b, "zh-CN"));
		files.sort((a, b) => a.localeCompare(b, "zh-CN"));
		fileEntries.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
		// 回包前再验身份与路径（目录未被替换/换向）。
		const after = fstatSync(dirFd);
		if (after.dev !== bound.stat.dev || after.ino !== bound.stat.ino) return failure(403, "path-outside-workspace");
		const actual = procReadlink(dirFd);
		if (actual !== bound.expectedPath || !isInsideRoot(root.realPath, actual)) {
			return failure(403, "path-outside-workspace");
		}
		const parent = validated.segments.length <= 1
			? null
			: validated.segments.slice(0, -1).join("/");
		return {
			ok: true,
			path: validated.path,
			parent,
			dirs,
			files,
			fileEntries,
		};
	} finally {
		closeQuietly(dirFd);
	}
}

function mimeOfName(name) {
	const lower = String(name).toLowerCase();
	const dot = lower.lastIndexOf(".");
	if (dot < 0) return "application/octet-stream";
	return MIME_BY_EXTENSION[lower.slice(dot)] ?? "application/octet-stream";
}

// 与 index.js 的 FILE_MIME 保持最小一致（仅目录列表 fileEntries 展示用）。
const MIME_BY_EXTENSION = {
	".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".ts": "text/plain; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".xml": "application/xml; charset=utf-8",
	".yml": "text/plain; charset=utf-8",
	".yaml": "text/plain; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".pdf": "application/pdf",
	".zip": "application/zip",
	".gz": "application/gzip",
	".tar": "application/x-tar",
	".mp3": "audio/mpeg",
	".mp4": "video/mp4",
	".wasm": "application/wasm",
};

/**
 * 打开根内普通文件（绑定目录句柄逐段遍历 + O_NOFOLLOW + fstat 普通文件 +
 * proc 实际路径/身份复验），返回 **已打开的 fd**；流式读取必须用同一 fd。
 *
 * 调用方负责在 finally/断连时关闭 `fd`（`serveFileBytes` 接收 opened 后托管所有权）。
 * 目录/符号链接/越界/身份不符统一拒绝。
 */
export function openBrowseFile({ root, relativePath } = {}) {
	const validated = validateBrowseRelativePath(relativePath, { allowEmpty: false });
	if (!validated.ok) return validated;
	const segments = validated.segments;
	const last = segments[segments.length - 1];
	const parentSegments = segments.slice(0, -1);
	const bound = openBoundDirectory(root, parentSegments, "file-not-found");
	if (!bound.ok) {
		if (bound.notDirectory || bound.status === 404) return failure(404, "file-not-found");
		return bound;
	}
	const dirFd = bound.fd;
	try {
		const childPath = `${PROC_FD_ROOT}/${dirFd}/${last}`;
		let childStat;
		try {
			childStat = lstatSync(childPath);
		} catch (err) {
			if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return failure(404, "file-not-found");
			return failure(403, "path-outside-workspace");
		}
		if (childStat.isSymbolicLink()) return failure(403, "path-outside-workspace");
		if (childStat.isDirectory()) return failure(400, "not-a-file");
		let fd = null;
		try {
			fd = openSync(
				childPath,
				constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0),
			);
			const stats = fstatSync(fd);
			if (!stats.isFile()) {
				closeQuietly(fd);
				return failure(400, "not-a-file");
			}
			if (stats.dev !== childStat.dev || stats.ino !== childStat.ino) {
				closeQuietly(fd);
				return failure(403, "path-outside-workspace");
			}
			const actual = procReadlink(fd);
			const expected = bound.expectedPath === "/" ? `/${last}` : `${bound.expectedPath}/${last}`;
			// 严格绑定：实际路径必须等于预期规范路径（在根内且没有换向/改名）。
			if (actual !== expected || !isInsideRoot(root.realPath, actual)) {
				closeQuietly(fd);
				return failure(403, "path-outside-workspace");
			}
			const rel = relative(root.realPath, actual);
			if (rel.split(sep).some((part) => part !== "" && isGitAliasName(part))) {
				closeQuietly(fd);
				return failure(403, "path-outside-workspace");
			}
			// 打开后父目录句柄身份仍一致。
			const parentAgain = fstatSync(dirFd);
			if (parentAgain.dev !== bound.stat.dev || parentAgain.ino !== bound.stat.ino) {
				closeQuietly(fd);
				return failure(403, "path-outside-workspace");
			}
			return { ok: true, fd, stats, actualPath: actual, name: last };
		} catch (err) {
			if (fd !== null) closeQuietly(fd);
			const code = err?.code;
			if (code === "ELOOP") return failure(403, "path-outside-workspace");
			if (code === "EACCES" || code === "EPERM") return failure(403, "file-forbidden");
			if (code === "EISDIR") return failure(400, "not-a-file");
			return failure(404, "file-not-found");
		}
	} finally {
		closeQuietly(dirFd);
	}
}

/** 从已打开并校验的 fd 同步读完全部字节（图片端点用；调用方负责关闭 fd）。 */
export function readOpenedFileBytes(fd, stats) {
	const size = Number(stats?.size ?? 0);
	if (!Number.isSafeInteger(size) || size <= 0) return { ok: false, status: 404, code: "file-not-found" };
	const buffer = Buffer.alloc(size);
	let offset = 0;
	try {
		while (offset < size) {
			const read = readSync(fd, buffer, offset, size - offset, offset);
			if (!Number.isInteger(read) || read <= 0) break;
			offset += read;
		}
	} catch {
		return { ok: false, status: 404, code: "file-not-found" };
	}
	if (offset === 0) return { ok: false, status: 404, code: "file-not-found" };
	return { ok: true, bytes: buffer.subarray(0, offset) };
}
