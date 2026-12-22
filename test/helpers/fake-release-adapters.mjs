// 发布工具测试用的**离线假适配器**（issue #43）。
//
// 通过 `--adapters <this file>` + 环境变量 DSH_RELEASE_FAKE_STATE=<state.json> 注入：
// 所有 git / npm 访问都从 state.json 读取，零网络、零真实仓库写入。
// 需要记录副作用的测试可设置 DSH_RELEASE_FAKE_CALLS=<jsonl>，createBranchWithFile 会追加一行。
import fs from "node:fs";
import { normalizeVersionTimes } from "../../tools/release/lib/release-adapters.mjs";

function readState(env) {
	const file = env.DSH_RELEASE_FAKE_STATE;
	if (!file) throw new Error("DSH_RELEASE_FAKE_STATE 未设置");
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

function recordCall(env, entry) {
	if (!env.DSH_RELEASE_FAKE_CALLS) return;
	fs.appendFileSync(env.DSH_RELEASE_FAKE_CALLS, `${JSON.stringify(entry)}\n`, "utf8");
}

export function createAdapters({ env = process.env, packageName = null } = {}) {
	const state = readState(env);
	const git = {
		fetch({ remotes = ["origin", "github"] } = {}) {
			recordCall(env, { kind: "git.fetch", remotes });
			if (state.failFetch) {
				const error = new Error(state.failFetch);
				if (state.failFetchReason) error.releaseReason = state.failFetchReason;
				throw error;
			}
		},
		revParse(ref) {
			if (state.revParse?.[ref] !== undefined) return state.revParse[ref];
			const meta = /^refs\/remotes\/([^/]+)\/release-meta$/.exec(String(ref));
			if (meta) return state.releaseMeta?.[meta[1]]?.sha ?? null;
			if (ref === "HEAD") return "HEAD";
			return null;
		},
		show(ref, filePath) {
			if (state.refFiles?.[ref]?.[filePath] !== undefined) return state.refFiles[ref][filePath];
			const meta = /^refs\/remotes\/([^/]+)\/release-meta$/.exec(String(ref));
			if (meta) {
				const source = state.releaseMeta?.[meta[1]];
				return source && filePath === "build-policy.json" ? source.content : null;
			}
			return state.tagFiles?.[ref]?.[filePath] ?? null;
		},
		listTags() {
			return state.tags ?? [];
		},
		listRemoteTags(remote) {
			if (state.remoteTagsError?.[remote]) throw new Error(state.remoteTagsError[remote]);
			return state.remoteTags?.[remote] ?? [];
		},
		createBranchWithFile(args) {
			recordCall(env, { kind: "git.createBranchWithFile", ...args });
			if (state.forbidWrites) throw new Error("fake git: createBranchWithFile 是写操作（S1 危险路径不得触达）");
			return { branch: args.branch, commit: "f".repeat(40), base: "e".repeat(40), path: args.path };
		},
	};
	const npm = {
		listVersions() {
			recordCall(env, { kind: "npm.listVersions" });
			if (state.npmError) throw new Error(state.npmError);
			return state.npm?.versions ?? [];
		},
		viewVersion(_packageName, version) {
			if (state.npmViewError) throw new Error(state.npmViewError);
			return state.npm?.metadata?.[version] ?? null;
		},
		distTags() {
			if (state.npmDistTagsError) throw new Error(state.npmDistTagsError);
			return state.npm?.distTags ?? {};
		},
		downloadTarball(_packageName, version) {
			const file = state.npm?.tarballs?.[version];
			if (!file) throw new Error(`fake tarball missing: ${version}`);
			return { file, filename: file.split("/").pop() };
		},
		// #220 S1：发布端写操作只用于**计数**（test/helpers/release-write-sink.mjs 断言为 0）。
		// 假夹具一被调用就记录并抛错：危险路径若真的走到发布/移动 tag，测试会以写次数 > 0 失败。
		// 默认一被调用就记录并抛错（危险路径写次数 > 0 即测试失败）；只有显式
		// `state.allowWrites=true` 的端到端演练才允许执行并返回成功。
		publish(...args) {
			recordCall(env, { kind: "npm.publish", args: args.map(String) });
			if (state.allowWrites) return { ok: true, published: args.map(String) };
			throw new Error("fake npm: publish 是写操作（S1 危险路径不得触达）");
		},
		distTagAdd(...args) {
			recordCall(env, { kind: "npm.distTagAdd", args: args.map(String) });
			if (state.allowWrites) return { ok: true };
			throw new Error("fake npm: dist-tag add 是写操作（S1 危险路径不得触达）");
		},
		distTagRemove(...args) {
			recordCall(env, { kind: "npm.distTagRemove", args: args.map(String) });
			if (state.allowWrites) return { ok: true };
			throw new Error("fake npm: dist-tag rm 是写操作（S1 危险路径不得触达）");
		},
		// `state.npm.times` 支持三种写法（测试按需选）：
		//   1. 省略 → unavailable/missing（最严格：读不到）；
		//   2. 显式 View `{k:"valid", value:{版本:时间戳}}` / `{k:"unavailable", reason}`；
		//   3. 原始 npm `time` 形状（普通对象）→ 交给真实 normalizeVersionTimes 归类。
		versionTimes(pkg = packageName) {
			recordCall(env, { kind: "npm.versionTimes", pkg: String(pkg) });
			if (state.npm?.timesError) throw new Error(state.npm.timesError);
			const times = state.npm?.times;
			if (times === undefined) return { k: "unavailable", reason: "missing" };
			if (times !== null && typeof times === "object" && !Array.isArray(times) && typeof times.k === "string") {
				if (times.k === "valid") return { k: "valid", value: new Map(Object.entries(times.value ?? {})) };
				return { k: "unavailable", reason: times.reason ?? "malformed" };
			}
			return normalizeVersionTimes(times);
		},
	};
	return { git, npm };
}
