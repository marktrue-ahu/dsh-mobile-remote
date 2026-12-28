// 旧插件自更新事务的只读/定位 helper。
//
// 自更新已移除：这里只保留旧事务文件的读取、旧遗留锁核对所需的定位与终态判定；
// 不再写入新事务、获取/释放自更新锁或驱动监督器。
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

/** 事务阶段（旧记录只读判定用）。 */
export const TRANSACTION_PHASE = {
	STAGING: "staging",
	INSTALLING: "installing",
	RESTART_PENDING: "restart-pending",
	ROLLING_BACK: "rolling-back",
	SETTLED: "settled",
	ROLLED_BACK: "rolled-back",
	FAILED: "failed",
};

export function newOperationId() {
	return randomUUID();
}

/** 旧事务状态文件（只读核对；不再写入新事务）。 */
export function transactionFile(home) {
	return join(home, ".dsh", "mobile-remote", "plugin-update-transaction.json");
}

export function readTransaction(file) {
	try {
		const doc = JSON.parse(readFileSync(file, "utf8"));
		return doc && typeof doc === "object" ? doc : null;
	} catch {
		return null;
	}
}

/** 旧事务是否已到终态（仅终态可安全释放旧遗留锁）。 */
export function isTerminalPhase(phase) {
	return phase === TRANSACTION_PHASE.SETTLED || phase === TRANSACTION_PHASE.ROLLED_BACK || phase === TRANSACTION_PHASE.FAILED;
}

/** 旧键：早期安装用的包名（保持向后兼容）。 */
export const LEGACY_DEPENDENCY_KEY = "dsh-mobile-remote";

/**
 * 本插件在 profile 里可能出现的依赖键。
 * 包名一旦带 scope（npm 正式渠道），profile 的依赖键就变成 `@scope/name`，
 * 因此键从插件自己的 package.json 推导。
 */
export function dependencyKeysFor(pluginRoot, { readJson = readJsonFile } = {}) {
	const keys = [];
	try {
		const name = readJson(join(pluginRoot, "package.json"))?.name;
		if (typeof name === "string" && name.trim() !== "") keys.push(name.trim());
	} catch {
		// 读不到自己的包名时只留旧键
	}
	if (!keys.includes(LEGACY_DEPENDENCY_KEY)) keys.push(LEGACY_DEPENDENCY_KEY);
	return keys;
}

/** 在 profile 的 dependencies 里找出实际使用的那个依赖键（找不到返回空串）。 */
export function dependencyKeyIn(doc, keys = [LEGACY_DEPENDENCY_KEY]) {
	for (const key of keys) {
		if (typeof doc?.dependencies?.[key] === "string") return key;
	}
	return "";
}

/** 定位 profile 目录：从插件真实路径向上找第一个声明了本插件依赖的 package.json。 */
export function findProfileDir(startDir, { readJson = readJsonFile, maxDepth = 8, keys } = {}) {
	const dependencyKeys = keys ?? dependencyKeysFor(startDir, { readJson });
	let dir = resolve(startDir);
	for (let i = 0; i < maxDepth; i++) {
		try {
			const doc = readJson(join(dir, "package.json"));
			if (dependencyKeyIn(doc, dependencyKeys) !== "") return dir;
		} catch {
			// 该层没有 package.json 或不可读：继续向上
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return "";
}

function readJsonFile(file) {
	return JSON.parse(readFileSync(file, "utf8"));
}
