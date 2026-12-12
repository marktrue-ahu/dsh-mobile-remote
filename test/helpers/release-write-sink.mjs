// #220 S1：发布工具的「写次数」观测夹具。
//
// 危险路径测试的验收写法是「尝试越权 → 假 sink 写次数为 0」。本助手把所有可能的副作用
// 收敛成一个可计数对象：
//   1. 文件 sink：策略文件（release-meta 的 build-policy.json 工作副本）与调用方指定的
//      其它文件，内容哈希变化即记为一次写；
//   2. 命令 sink：假 git/npm 适配器通过 DSH_RELEASE_FAKE_CALLS 追加的 JSONL，其中
//      npm.publish / npm.distTagAdd / npm.distTagRemove / git.createBranchWithFile 等
//      写类调用逐条计数（假适配器在记录后直接抛错，确保「被调用」也不会静默成功）。
import crypto from "node:crypto";
import fs from "node:fs";

/** 记为「写」的假适配器调用类型（读类调用不计数）。 */
export const WRITE_CALL_KINDS = Object.freeze([
	"npm.publish",
	"npm.distTagAdd",
	"npm.distTagRemove",
	"git.createBranchWithFile",
	"git.push",
	"git.updateRef",
]);

function fileDigest(file) {
	if (!file) return null;
	try {
		return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
	} catch {
		return null;
	}
}

function readCalls(callsFile) {
	if (!callsFile || !fs.existsSync(callsFile)) return [];
	return fs.readFileSync(callsFile, "utf8")
		.split(/\r?\n/)
		.filter((line) => line.trim() !== "")
		.map((line) => {
			try {
				return JSON.parse(line);
			} catch {
				return { kind: "unparseable" };
			}
		});
}

/**
 * 创建写 sink：先快照，再在断言点比较。
 * @param {{policyFile?:string, callsFile?:string, files?:string[]}} input
 */
export function createWriteSink({ policyFile = null, callsFile = null, files = [] } = {}) {
	const tracked = [policyFile, ...files].filter(Boolean);
	const before = new Map(tracked.map((file) => [file, fileDigest(file)]));
	// 只统计**快照之后**新增的写调用：端到端演练里此前已经发生过合法的 publish，
	// 不能把历史写算到当前危险路径头上。
	const initialCalls = readCalls(callsFile).length;
	const snapshot = () => ({
		policyWrites: policyFile && fileDigest(policyFile) !== before.get(policyFile) ? 1 : 0,
		fileWrites: tracked.filter((file) => fileDigest(file) !== before.get(file)).length,
		calls: readCalls(callsFile),
		writes: readCalls(callsFile).filter((call) => WRITE_CALL_KINDS.includes(call?.kind)),
	});
	return {
		/** 快照之后新增的写类调用（npm.publish / dist-tag / release-meta 提交）。 */
		writes() {
			return readCalls(callsFile).slice(initialCalls).filter((call) => WRITE_CALL_KINDS.includes(call?.kind));
		},
		/** 文件类写次数（策略文件内容变化即 1 次）。 */
		policyWrites() {
			return policyFile && fileDigest(policyFile) !== before.get(policyFile) ? 1 : 0;
		},
		/** 总写次数：命令写 + 文件写。 */
		total() {
			return this.writes().length + tracked.filter((file) => fileDigest(file) !== before.get(file)).length;
		},
		snapshot,
	};
}
