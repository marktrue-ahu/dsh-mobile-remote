#!/usr/bin/env node
// 发布政策（issue #43 / ADR 0025 / docs/design/alpha-release-global-build.md rev.3）的**纯判定**实现。
//
// 本模块零网络、零文件、零 git：只接收已经取到的数据（build-policy 文本、npm 元数据、
// 本地版本号），返回 `{ok, reasons[], ...}` 或稳定的决策对象。调用方负责：
//   - tools/next-build.mjs          分配端（只读 git/npm 适配器）
//   - tools/prepare-release.mjs     原子 bump
//   - tools/release-meta-bootstrap.mjs  迁移种子
//   - tools/release-gate.mjs        CI 预检 / 发布意图 / 指针校验
//
// 一切 fail-closed：缺数据、非法数据、双源不一致都返回 `ok:false` 和稳定 reason code，
// 绝不「从 0 开始」「跳过未知记录」或把超时当作确定未发布。
//
// 关键语义（设计稿 rev.3）：
//   - 发布前沿 = max(已发布新 carrier 的 appVersion build, legacyCarriers 的 appBuild)；
//     工作区 pubspec、未发布 tag、设备记录都不构成前沿。
//   - legacy carrier（迁移前缺顶层 appVersion）只能凭 release-meta 的已核验映射参与前沿；
//     未登记且缺 appVersion → fail-closed；已登记但 integrity 不符 → fail-closed。
//   - CI 的 build 校验在「已发布状态判定」之后：全发布重跑只读成功；部分恢复排除自身
//     carrier 后校验；新发布要求 > 发布前沿。**不使用全量 tag 最大值**。
//   - app 指针比较**剥离 -app 后的配对插件版本**（SemVer），先比较后移动、不得回退。
//   - latest 只有 stable 可以前进；prerelease 前后必须保持不变。
//   - 未确认发布（submitted/carrier-published/unknown intent）阻断后续分配与发布；
//     carrier-published 表示「载体已确认可见、插件未发布」的半发布状态，同一 tag 可续跑；
//     unknown 必须人工恢复，恢复入口需显式授权（workflow_dispatch resume_unknown）。

import crypto from "node:crypto";

export const RELEASE_META_BRANCH = "release-meta";
export const RELEASE_META_PATH = "build-policy.json";
export const BUILD_POLICY_SCHEMA = 1;
/** 迁移水位种子值（设计稿 §12：develop 迁移时 build 32）。 */
export const MIGRATION_WATERMARK = 32;

/**
 * 发布意图状态（issue #219）：
 *   submitted         已写入意图，**publish 请求尚未发出**（可无条件续跑）；
 *   publishing        publish 请求已发出、结果未确认（runner 中断/取消的窗口；恢复必须显式授权）；
 *   carrier-published 半发布：carrier 已确认可见、插件未确认（可续跑同一 tag，无需 revert 台账）；
 *   unknown           提交后可见性无法确认，必须人工复核/显式 resume；
 *   published/failed  已确认终态（不可再迁移）。
 */
export const INTENT_STATUSES = Object.freeze(["submitted", "publishing", "carrier-published", "unknown", "published", "failed"]);
/** 未关闭（阻断后续发布）的状态。 */
export const OPEN_INTENT_STATUSES = Object.freeze(["submitted", "publishing", "carrier-published", "unknown"]);
/** 终态：只能写入，不能再迁移。 */
export const TERMINAL_INTENT_STATUSES = Object.freeze(["published", "failed"]);
/**
 * `publishing` attempt 的产物阶段（issue #219 复审）：carrier 与 plugin 是两次独立请求，
 * 只记录笼统的 publishing 会在「插件请求已发出但不可见」时被 carrier 可见性误降级。
 */
export const PUBLISH_PHASES = Object.freeze(["carrier", "plugin"]);
/**
 * 发布意图状态迁移矩阵（`mark-intent` 只允许下列迁移；同状态是幂等 no-op）。
 * 旧台账（submitted/unknown/published/failed 四条状态）仍按原语义可读：
 * submitted → unknown/published/failed 与 unknown → published/failed 保持兼容；
 * carrier-published 只新增半发布恢复路径，不改变成功路径的对外语义。
 */
export const INTENT_STATUS_TRANSITIONS = Object.freeze({
	// `publishing` 在 npm publish 之前写入，覆盖「请求已发出、标记前中断」的窗口。
	submitted: Object.freeze(["publishing", "carrier-published", "unknown", "published", "failed"]),
	// 明确的 publish 拒绝（请求到达 registry 但被拒绝）回到「请求未发出」语义的 submitted，
	// 只有这一个方向允许 publishing → submitted；其它状态不能借此重置。
	publishing: Object.freeze(["submitted", "carrier-published", "unknown", "published", "failed"]),
	// 半发布恢复重新尝试插件发布时也要先写 publishing。
	"carrier-published": Object.freeze(["publishing", "unknown", "published", "failed"]),
	// unknown 经显式 resume 才允许重新进入 publishing 重试。
	unknown: Object.freeze(["publishing", "carrier-published", "published", "failed"]),
	published: Object.freeze([]),
	failed: Object.freeze([]),
});

/** 是否允许 `from → to` 的状态迁移（同状态由调用方按幂等处理）。 */
export function intentStatusTransitionAllowed(from, to) {
	const allowed = INTENT_STATUS_TRANSITIONS[from];
	return Array.isArray(allowed) && allowed.includes(to);
}

/** registry 可见性探测的稳定分类（P0-1：不要把超时一律当 unknown）。 */
export const VISIBILITY_STATES = Object.freeze({
	VISIBLE: "visible",
	ACCEPTED_NOT_VISIBLE: "accepted-not-visible",
	STAGED: "staged",
	NOT_ACCEPTED: "not-accepted",
	UNKNOWN: "unknown",
});

/** 已发布状态（`classifyPublishState`）。 */
export const PUBLISH_STATES = Object.freeze({
	FULLY_PUBLISHED: "fully-published",
	PARTIAL_CARRIER: "partial-carrier",
	PARTIAL_PLUGIN: "partial-plugin",
	FRESH: "fresh",
});

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const APP_VERSION_RE = /^(\d+\.\d+\.\d+)\+(\d+)$/;
const RELEASE_TAG_RE = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/;
// npm 的 dist.integrity：sha512-<88 字符 base64>（64 字节 → 88 字符，固定以 == 结尾）。
const INTEGRITY_RE = /^sha512-[A-Za-z0-9+/]{86}==$/;

// ── 基础解析 / reason 工具 ───────────────────────────────────────────────────────────

/** 稳定 reason：`{code, detail}`。detail 只用于人读，判定只看 code。 */
export function reason(code, detail = "") {
	return { code, detail: String(detail) };
}

function failure(code, detail = "") {
	return { ok: false, reasons: [reason(code, detail)] };
}

export function isPositiveInteger(value) {
	return Number.isSafeInteger(value) && value > 0;
}

export function isNonNegativeInteger(value) {
	return Number.isSafeInteger(value) && value >= 0;
}

/**
 * 解析 SemVer（允许 prerelease，不接受 `+build`；prerelease 的 `.app` 后缀视为非法插件版本）。
 * @returns {{major:bigint, minor:bigint, patch:bigint, prerelease:string[]}|null}
 */
export function parseSemver(value) {
	const match = SEMVER_RE.exec(String(value ?? ""));
	if (!match) return null;
	// SemVer：核心数字与预发布中的数字标识都不得有前导零（`03`/`alpha.01` 非法）。
	const numericCore = [match[1], match[2], match[3]];
	if (numericCore.some((part) => !/^(0|[1-9]\d*)$/.test(part))) return null;
	const prerelease = match[4] ? match[4].split(".") : [];
	if (prerelease.some((part) => part === "")) return null;
	if (prerelease.some((part) => /^\d+$/.test(part) && !/^(0|[1-9]\d*)$/.test(part))) return null;
	return { major: BigInt(match[1]), minor: BigInt(match[2]), patch: BigInt(match[3]), prerelease };
}

/** 插件版本（`X.Y.Z[-pre]`）；prerelease 不得以 `.app` 结尾（与载体后缀歧义）。 */
export function isPluginVersion(value) {
	const parsed = parseSemver(value);
	if (parsed === null) return false;
	return !parsed.prerelease.some((part, index, list) => part === "app" && index === list.length - 1);
}

/**
 * SemVer 比较（-1/0/1）。任一侧非法抛错；调用方应先校验。
 */
export function compareSemver(left, right) {
	const a = parseSemver(left);
	const b = parseSemver(right);
	if (a === null || b === null) throw new Error(`invalid SemVer: ${left} / ${right}`);
	for (const key of ["major", "minor", "patch"]) {
		if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
	}
	if (a.prerelease.length === 0 || b.prerelease.length === 0) {
		if (a.prerelease.length === b.prerelease.length) return 0;
		return a.prerelease.length > 0 ? -1 : 1;
	}
	for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
		const x = a.prerelease[index];
		const y = b.prerelease[index];
		if (x === undefined || y === undefined) {
			if (x === y) return 0;
			return x === undefined ? -1 : 1;
		}
		if (x === y) continue;
		const xNumeric = /^\d+$/.test(x);
		const yNumeric = /^\d+$/.test(y);
		if (xNumeric && yNumeric) return BigInt(x) < BigInt(y) ? -1 : 1;
		if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
		return x < y ? -1 : 1;
	}
	return 0;
}

/** 解析 App 版本 `X.Y.Z` / `X.Y.Z+N`；build 缺失时返回 null build（App 发布必须带 +N）。 */
export function parseAppVersion(value) {
	const match = APP_VERSION_RE.exec(String(value ?? ""));
	if (match) return { version: match[1], build: Number.parseInt(match[2], 10) };
	const plain = /^(\d+\.\d+\.\d+)$/.exec(String(value ?? ""));
	return plain ? { version: plain[1], build: null } : null;
}

/** 从 carrier 版本剥离**唯一的**末尾 `-app`，得到配对插件版本；非法返回 null。 */
export function pluginVersionFromCarrier(carrierVersion) {
	const text = String(carrierVersion ?? "");
	if (!text.endsWith("-app")) return null;
	const plugin = text.slice(0, -4);
	return isPluginVersion(plugin) ? plugin : null;
}

/** 解析 carrier 版本 `X.Y.Z[-pre]-app`。 */
export function parseCarrierVersion(carrierVersion) {
	const plugin = pluginVersionFromCarrier(carrierVersion);
	return plugin === null ? null : { carrierVersion: String(carrierVersion), pluginVersion: plugin, core: plugin.split("-")[0] };
}

/**
 * 解析发布 tag `vX.Y.Z[-alpha.N|-rc.N|-<pre>]`。
 * kind：stable / alpha / rc / prerelease-other（本期只支持 alpha/rc/stable）。
 */
export function parseReleaseTag(tag) {
	const match = RELEASE_TAG_RE.exec(String(tag ?? ""));
	if (!match) return null;
	const pluginVersion = match[1];
	if (!isPluginVersion(pluginVersion)) return null;
	const parsed = parseSemver(pluginVersion);
	const prerelease = parsed.prerelease.join(".");
	let kind = "stable";
	if (prerelease !== "") {
		const channel = prerelease.split(".")[0];
		kind = channel === "alpha" || channel === "rc" ? channel : "prerelease-other";
	}
	return { tag: String(tag), pluginVersion, core: pluginVersion.split("-")[0], kind, prerelease: prerelease || null };
}

/** tag / 插件版本的发布通道；非法或不支持返回 null。 */
export function releaseChannel(pluginVersionOrTag) {
	const text = String(pluginVersionOrTag ?? "");
	const parsed = text.startsWith("v") ? parseReleaseTag(text) : parseReleaseTag(`v${text}`);
	if (parsed === null || parsed.kind === "prerelease-other") return null;
	return parsed.kind;
}

/** 计算 buffer 的 npm integrity（`sha512-<base64>`）；用于 bootstrap/verify 的离线校验。 */
export function integrityFromBuffer(buffer) {
	return `sha512-${crypto.createHash("sha512").update(buffer).digest("base64")}`;
}

// ── build-policy.json（release-meta 权威记录）────────────────────────────────────────

/** 解析 build-policy.json 文本并校验 schema；fail-closed。 */
export function parseBuildPolicy(text) {
	let value;
	try {
		value = JSON.parse(String(text ?? ""));
	} catch (error) {
		return { ok: false, policy: null, reasons: [reason("build-policy-json-invalid", error?.message ?? String(error))] };
	}
	const validation = validateBuildPolicy(value);
	return validation.ok
		? { ok: true, policy: validation.policy, reasons: [] }
		: { ok: false, policy: null, reasons: validation.reasons };
}

/**
 * 校验 build-policy 结构（schema 1）：
 *   { schema: 1, watermark: int>0, legacyTags: vX.Y.Z[-pre][], legacyCarriers: [{version, integrity, appBuild}], intents?: [] }
 * 未知字段保留（向前兼容）；缺省 legacyTags/legacyCarriers/intents 视为空数组。
 */
export function validateBuildPolicy(value) {
	const reasons = [];
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return { ok: false, reasons: [reason("build-policy-schema-invalid", "build-policy 必须是对象")] };
	}
	if (value.schema !== BUILD_POLICY_SCHEMA) {
		reasons.push(reason("build-policy-schema-unsupported", `schema=${JSON.stringify(value.schema)} 期望=${BUILD_POLICY_SCHEMA}`));
	}
	if (!isPositiveInteger(value.watermark)) {
		reasons.push(reason("build-policy-watermark-invalid", `watermark=${JSON.stringify(value.watermark)}`));
	}
	const legacyTags = value.legacyTags ?? [];
	if (!Array.isArray(legacyTags)) {
		reasons.push(reason("build-policy-legacy-tags-invalid", "legacyTags 必须是数组"));
	} else {
		const seen = new Set();
		for (const tag of legacyTags) {
			const parsed = parseReleaseTag(tag);
			if (parsed === null) {
				reasons.push(reason("build-policy-legacy-tags-invalid", `非法 tag: ${JSON.stringify(tag)}`));
				continue;
			}
			if (seen.has(parsed.tag)) {
				reasons.push(reason("build-policy-legacy-tags-invalid", `重复 tag: ${parsed.tag}`));
			}
			seen.add(parsed.tag);
		}
	}
	const legacyCarriers = value.legacyCarriers ?? [];
	const carrierVersions = new Set();
	if (!Array.isArray(legacyCarriers)) {
		reasons.push(reason("build-policy-legacy-carriers-invalid", "legacyCarriers 必须是数组"));
	} else {
		for (const entry of legacyCarriers) {
			if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
				reasons.push(reason("build-policy-legacy-carriers-invalid", "legacyCarriers 条目必须是对象"));
				continue;
			}
			const parsed = parseCarrierVersion(entry.version);
			if (parsed === null) {
				reasons.push(reason("build-policy-legacy-carriers-invalid", `非法 carrier 版本: ${JSON.stringify(entry.version)}`));
			} else if (carrierVersions.has(parsed.carrierVersion)) {
				reasons.push(reason("build-policy-legacy-carriers-invalid", `重复 carrier: ${parsed.carrierVersion}`));
			} else {
				carrierVersions.add(parsed.carrierVersion);
			}
			if (typeof entry.integrity !== "string" || !INTEGRITY_RE.test(entry.integrity)) {
				reasons.push(reason("build-policy-legacy-carriers-invalid", `carrier ${entry.version ?? "?"} 的 integrity 非法: ${JSON.stringify(entry.integrity)}`));
			}
			if (!isPositiveInteger(entry.appBuild)) {
				reasons.push(reason("build-policy-legacy-carriers-invalid", `carrier ${entry.version ?? "?"} 的 appBuild 非法: ${JSON.stringify(entry.appBuild)}`));
			}
		}
	}
	const intents = value.intents ?? [];
	if (!Array.isArray(intents)) {
		reasons.push(reason("build-policy-intents-invalid", "intents 必须是数组"));
	} else {
		const openTags = new Set();
		for (const intent of intents) {
			const validation = validateReleaseIntent(intent);
			if (!validation.ok) {
				reasons.push(...validation.reasons);
				continue;
			}
			if (OPEN_INTENT_STATUSES.includes(intent.status)) {
				if (openTags.has(intent.tag)) {
					reasons.push(reason("build-policy-intents-invalid", `同一 tag 存在多个未关闭意图: ${intent.tag}`));
				}
				openTags.add(intent.tag);
			}
		}
	}
	return {
		ok: reasons.length === 0,
		policy: {
			...value,
			legacyTags: Array.isArray(legacyTags) ? [...legacyTags] : [],
			legacyCarriers: Array.isArray(legacyCarriers) ? legacyCarriers.map((entry) => ({ ...entry })) : [],
			intents: Array.isArray(intents) ? intents.map((entry) => ({ ...entry })) : [],
		},
		reasons,
	};
}

/** 稳定序列化（用于写 release-meta）：2 空格缩进 + 末尾换行。 */
export function serializeBuildPolicy(policy) {
	return `${JSON.stringify(policy, null, 2)}\n`;
}

/**
 * 双远端 release-meta 一致性：必须两个数据源都有、SHA 相同、内容逐字节相同。
 * @param {{origin?: {sha?:string|null, content?:string|null, ref?:string}, github?: {sha?:string|null, content?:string|null, ref?:string}, requireBoth?: boolean}} sources
 */
export function assertReleaseMetaSources({ origin = {}, github = {}, requireBoth = true } = {}) {
	const reasons = [];
	const sources = requireBoth ? [["origin", origin], ["github", github]] : [["origin", origin]];
	const observed = [];
	for (const [name, source] of sources) {
		if (typeof source.sha !== "string" || source.sha === "" || typeof source.content !== "string") {
			reasons.push(reason("release-meta-missing", `${name}/release-meta 不可用（ref=${source.ref ?? name}）`));
			continue;
		}
		observed.push({ name, sha: source.sha, content: source.content });
	}
	if (observed.length === sources.length && observed.length === 2) {
		const [first, second] = observed;
		if (first.sha !== second.sha) {
			reasons.push(reason("release-meta-diverged", `reference SHA 不一致: ${first.name}=${first.sha} ${second.name}=${second.sha}`));
		}
		if (first.content !== second.content) {
			reasons.push(reason("release-meta-diverged", `${first.name}/${RELEASE_META_PATH} 与 ${second.name}/${RELEASE_META_PATH} 内容不一致`));
		}
	}
	return { ok: reasons.length === 0, reasons, sources: observed };
}

/**
 * 校验 release-meta 来源并解析 policy（组合 helper；CI/local 共用）。
 * @param {{origin?: object, github?: object, requireBoth?: boolean}} sources
 * @returns {{ok:boolean, policy:object|null, sources:object[], reasons:object[]}}
 */
export function loadBuildPolicyFromSources(sources) {
	const consistency = assertReleaseMetaSources(sources);
	if (!consistency.ok) return { ok: false, policy: null, sources: consistency.sources, reasons: consistency.reasons };
	const parsed = parseBuildPolicy(consistency.sources[0].content);
	return { ok: parsed.ok, policy: parsed.policy, sources: consistency.sources, reasons: parsed.reasons };
}

/** 水位只允许抬高；`reasons` 非空即拒绝写 release-meta。 */
export function assertWatermarkNotRegressed(previousWatermark, nextWatermark) {
	const reasons = [];
	if (!isPositiveInteger(previousWatermark)) reasons.push(reason("build-policy-watermark-invalid", `旧 watermark=${JSON.stringify(previousWatermark)}`));
	if (!isPositiveInteger(nextWatermark)) reasons.push(reason("build-policy-watermark-invalid", `新 watermark=${JSON.stringify(nextWatermark)}`));
	if (reasons.length === 0 && nextWatermark < previousWatermark) {
		reasons.push(reason("build-policy-watermark-regressed", `${previousWatermark} -> ${nextWatermark}`));
	}
	return { ok: reasons.length === 0, reasons };
}

// ── 发布前沿（只由已发布 carrier 事实决定）─────────────────────────────────────────

/**
 * 计算发布前沿：`max(已发布新 carrier 的 appVersion build, legacyCarriers 的 appBuild)`。
 *
 * @param {{
 *   newCarrierAppVersions?: Array<{version?:string, appVersion?:string|null, integrity?:string}|string>,
 *   legacyCarriers?: Array<{version:string, integrity:string, appBuild:number}>,
 *   registryIntegrity?: Record<string,string>,
 *   observedAppVersions?: Record<string,string>,
 * }} input
 * @returns {{ok:boolean, frontier:number, entries:Array<{version:string|null, build:number, source:string}>, reasons:object[]}}
 *
 * - 新 carrier 缺顶层 appVersion / appVersion 非法 → fail-closed（未登记 legacy 不得静默跳过）。
 * - 已登记 legacy carrier：integrity 与 registry 不符 → fail-closed；若 registry 同时可见顶层
 *   appVersion 且与登记的 appBuild 不一致 → fail-closed（防记录漂移）。
 */
export function computePublishedFrontier({
	newCarrierAppVersions = [],
	legacyCarriers = [],
	registryIntegrity = {},
	observedAppVersions = {},
} = {}) {
	const reasons = [];
	const entries = [];
	const legacyByVersion = new Map();
	for (const entry of Array.isArray(legacyCarriers) ? legacyCarriers : []) {
		const parsed = parseCarrierVersion(entry?.version);
		if (parsed === null) {
			reasons.push(reason("build-policy-legacy-carriers-invalid", `非法 legacy carrier: ${JSON.stringify(entry?.version)}`));
			continue;
		}
		if (!isPositiveInteger(entry.appBuild)) {
			reasons.push(reason("legacy-carrier-app-build-invalid", `${parsed.carrierVersion}: ${JSON.stringify(entry.appBuild)}`));
			continue;
		}
		legacyByVersion.set(parsed.carrierVersion, { ...entry, carrierVersion: parsed.carrierVersion });
	}
	const legacySeen = new Set();
	for (const raw of Array.isArray(newCarrierAppVersions) ? newCarrierAppVersions : []) {
		const entry = typeof raw === "string" ? { appVersion: raw } : { ...raw };
		const carrierParsed = parseCarrierVersion(entry.version);
		if (entry.version !== undefined && carrierParsed === null) {
			reasons.push(reason("carrier-version-invalid", JSON.stringify(entry.version)));
			continue;
		}
		const carrierVersion = carrierParsed?.carrierVersion ?? null;
		if (carrierVersion !== null && legacyByVersion.has(carrierVersion)) {
			// 已登记 legacy：以政策记录为准（appBuild），并核对可观测 integrity / appVersion。
			legacySeen.add(carrierVersion);
			const legacy = legacyByVersion.get(carrierVersion);
			const observedIntegrity = entry.integrity ?? registryIntegrity[carrierVersion];
			if (observedIntegrity !== undefined && observedIntegrity !== legacy.integrity) {
				reasons.push(reason("legacy-carrier-integrity-mismatch", `${carrierVersion}: registry=${observedIntegrity} policy=${legacy.integrity}`));
			}
			const observedAppVersion = entry.appVersion ?? observedAppVersions[carrierVersion];
			if (observedAppVersion !== undefined && observedAppVersion !== null && observedAppVersion !== "") {
				const parsedApp = parseAppVersion(observedAppVersion);
				if (parsedApp?.build !== null && parsedApp.build !== legacy.appBuild) {
					reasons.push(reason("legacy-carrier-build-mismatch", `${carrierVersion}: registry=${observedAppVersion} policy build=${legacy.appBuild}`));
				}
			}
			entries.push({ version: carrierVersion, build: legacy.appBuild, source: "legacy-carrier" });
			continue;
		}
		const appVersion = entry.appVersion;
		if (appVersion === undefined || appVersion === null || appVersion === "") {
			reasons.push(reason(
				"carrier-app-version-missing",
				`${carrierVersion ?? "<unknown>"} 缺顶层 appVersion 且未登记 legacyCarriers`,
			));
			continue;
		}
		const parsedApp = parseAppVersion(appVersion);
		if (parsedApp === null || parsedApp.build === null) {
			reasons.push(reason("carrier-app-version-invalid", `${carrierVersion ?? "<unknown>"}: ${JSON.stringify(appVersion)}`));
			continue;
		}
		const observedIntegrity = entry.integrity ?? (carrierVersion ? registryIntegrity[carrierVersion] : undefined);
		const expectedIntegrity = entry.expectedIntegrity;
		if (typeof expectedIntegrity === "string" && typeof observedIntegrity === "string" && expectedIntegrity !== observedIntegrity) {
			reasons.push(reason("carrier-integrity-mismatch", `${carrierVersion}: expected=${expectedIntegrity} registry=${observedIntegrity}`));
			continue;
		}
		entries.push({ version: carrierVersion, build: parsedApp.build, source: "carrier" });
	}
	for (const [carrierVersion, legacy] of legacyByVersion) {
		if (!legacySeen.has(carrierVersion)) {
			// 政策登记了但 npm 已不可见的 legacy carrier：不能当证据，也不能静默忽略。
			reasons.push(reason("legacy-carrier-unverified", `${carrierVersion} 已登记但 npm 未返回该版本`));
		}
	}
	const frontier = entries.reduce((max, entry) => (entry.build > max ? entry.build : max), 0);
	return { ok: reasons.length === 0, frontier, entries, reasons };
}

/**
 * 从「全部已发布 carrier 元数据」构造 computePublishedFrontier 入参。
 * @param {Array<{version:string, appVersion?:string|null, integrity?:string}>} carriers
 */
export function frontierInputFromCarriers(carriers) {
	const newCarrierAppVersions = [];
	const registryIntegrity = {};
	const observedAppVersions = {};
	for (const carrier of Array.isArray(carriers) ? carriers : []) {
		// 非法 carrier 版本不静默跳过：保留原始 version，由 computePublishedFrontier fail-closed。
		const parsed = parseCarrierVersion(carrier?.version);
		const version = parsed?.carrierVersion ?? carrier?.version;
		newCarrierAppVersions.push({
			version,
			appVersion: carrier.appVersion ?? null,
			integrity: carrier.integrity,
		});
		if (typeof version === "string") {
			if (typeof carrier.integrity === "string") registryIntegrity[version] = carrier.integrity;
			if (typeof carrier.appVersion === "string") observedAppVersions[version] = carrier.appVersion;
		}
	}
	return { newCarrierAppVersions, registryIntegrity, observedAppVersions };
}

// ── build 单调校验（CI，已发布状态判定之后）────────────────────────────────────────

/**
 * CI build 校验（设计稿 §5.2.5）：
 *   - 全发布重跑（fullyPublished）→ 跳过 build 校验，只读成功；
 *   - 部分恢复（partialOwnCarrierBuild 非 null）→ 调用方传入**排除自身 carrier 后**的 frontier，
 *     并要求自身 carrier 的 appVersion build 等于本次 build；
 *   - 新发布 → `build > watermark` 且 `build > 发布前沿`；legacy tag 不得作为新发布。
 *
 * 注意：不使用「所有 tag 的最大 build」，tag 集合在排队发布期间会变化。
 */
export function assertNewBuild({
	build,
	watermark,
	frontier = 0,
	fullyPublished = false,
	partialOwnCarrierBuild = null,
	legacyTag = false,
} = {}) {
	const reasons = [];
	if (!isPositiveInteger(watermark)) reasons.push(reason("watermark-invalid", JSON.stringify(watermark)));
	if (!isNonNegativeInteger(frontier)) reasons.push(reason("frontier-invalid", JSON.stringify(frontier)));
	if (!isPositiveInteger(build)) reasons.push(reason("build-invalid", JSON.stringify(build)));
	// 已发布 tag 的重跑是只读幂等：legacy 白名单只约束**新发布**，不阻断历史 tag 的重跑。
	if (fullyPublished) return { ok: reasons.length === 0, skipped: true, frontierUsed: null, partial: false, reasons };
	if (legacyTag) reasons.push(reason("tag-in-legacy-whitelist", "新 tag 不得落入 legacyTags 白名单"));
	if (reasons.length > 0) return { ok: false, skipped: false, frontierUsed: null, partial: false, reasons };

	const partial = partialOwnCarrierBuild !== null && partialOwnCarrierBuild !== undefined;
	if (partial) {
		if (!isPositiveInteger(partialOwnCarrierBuild)) {
			reasons.push(reason("build-invalid", `partialOwnCarrierBuild=${JSON.stringify(partialOwnCarrierBuild)}`));
		} else if (partialOwnCarrierBuild !== build) {
			reasons.push(reason("carrier-build-mismatch", `carrier appVersion build=${partialOwnCarrierBuild} 本次 build=${build}`));
		}
	}
	if (build <= watermark) {
		reasons.push(reason("build-not-above-watermark", `build=${build} <= watermark=${watermark}`));
	}
	if (build <= frontier) {
		reasons.push(reason("build-not-above-published-frontier", `build=${build} <= frontier=${frontier}`));
	}
	return { ok: reasons.length === 0, skipped: false, frontierUsed: frontier, partial, reasons };
}

// ── 已发布状态判定（必须在动态通道/回滚保护之前）────────────────────────────────────

/**
 * @param {boolean} pluginVisible 插件版本在 npm 可见
 * @param {boolean} carrierVisible 精确配对 carrier 在 npm 可见
 * @returns {"fully-published"|"partial-carrier"|"partial-plugin"|"fresh"}
 *
 * - 两者都可见：旧 tag 重跑必须**只读成功**（不要求当前 channel 仍指向它）。
 * - 只有 carrier 可见：部分恢复，排除自身 carrier 后校验 build。
 * - 只有插件可见：异常（插件先于载体可见），fail-closed 要求人工处理。
 */
export function classifyPublishState(pluginVisible, carrierVisible) {
	if (pluginVisible && carrierVisible) return PUBLISH_STATES.FULLY_PUBLISHED;
	if (carrierVisible) return PUBLISH_STATES.PARTIAL_CARRIER;
	if (pluginVisible) return PUBLISH_STATES.PARTIAL_PLUGIN;
	return PUBLISH_STATES.FRESH;
}

/** 已发布状态是否可继续本次发布会话（partial-plugin 一律 fail-closed）。 */
export function assertPublishStateSupported(state) {
	if (state === PUBLISH_STATES.PARTIAL_PLUGIN) {
		return {
			ok: false,
			reasons: [reason("publish-state-inconsistent", "插件已可见但配对 carrier 不可见：不得自动修复，需人工处理")],
		};
	}
	return { ok: true, reasons: [] };
}

// ── registry 可见性三态（P0-1 / P2-2）──────────────────────────────────────────────

/**
 * 把一次可见性探测归类为稳定三态之一（issue #219 P0-1）：
 *   - visible：`npm view <pkg>@<version>` 已解析出版本；
 *   - accepted-not-visible：版本不可见，但 `npm view <pkg> time` 已出现该版本条目
 *     （registry 已接受发布，只是 packument/dist-tag 尚未收敛；v3.4.1 的 40 分钟迟到即此态）
 *     ——这时应继续等待，而不是直接判 unknown；
 *   - staged：publish 返回 E409/staged 且无 time 记录（等待批准，不会自行可见）；
 *   - not-accepted：time 可读且没有该版本条目（窗口内未接受）；
 *   - unknown：time 也无法读取，证据不足。
 *
 * @param {{visible?:boolean, versionTime?:string|null, packageTimeAvailable?:boolean, stagedHint?:boolean}} input
 * @returns {"visible"|"accepted-not-visible"|"staged"|"not-accepted"|"unknown"}
 */
export function classifyRegistryVisibility({
	visible = false,
	versionTime = null,
	packageTimeAvailable = true,
	stagedHint = false,
} = {}) {
	if (visible) return VISIBILITY_STATES.VISIBLE;
	if (typeof versionTime === "string" && versionTime !== "") return VISIBILITY_STATES.ACCEPTED_NOT_VISIBLE;
	if (stagedHint) return VISIBILITY_STATES.STAGED;
	if (packageTimeAvailable) return VISIBILITY_STATES.NOT_ACCEPTED;
	return VISIBILITY_STATES.UNKNOWN;
}

// ── app / latest 指针（先比较后移动）────────────────────────────────────────────────

/**
 * app dist-tag 决策：比较 **剥离 `-app` 后的配对插件版本**，不得比较裸 carrier 字符串。
 * @param {string|null|undefined} currentCarrierVersion 当前 dist-tags.app 的值
 * @param {string} candidateCarrierVersion 本次待发布 carrier
 * @returns {{action:"move"|"keep"|"manual", reason:string, currentPluginVersion:string|null, candidatePluginVersion:string|null}}
 */
export function appDistTagDecision(currentCarrierVersion, candidateCarrierVersion) {
	const candidate = parseCarrierVersion(candidateCarrierVersion);
	if (candidate === null) {
		return { action: "manual", reason: "candidate-carrier-invalid", currentPluginVersion: null, candidatePluginVersion: null };
	}
	const currentText = currentCarrierVersion === null || currentCarrierVersion === undefined ? "" : String(currentCarrierVersion);
	if (currentText === "") {
		return { action: "move", reason: "app-unset", currentPluginVersion: null, candidatePluginVersion: candidate.pluginVersion };
	}
	const current = parseCarrierVersion(currentText);
	if (current === null) {
		return { action: "manual", reason: "app-pointer-not-carrier", currentPluginVersion: null, candidatePluginVersion: candidate.pluginVersion };
	}
	const order = compareSemver(candidate.pluginVersion, current.pluginVersion);
	if (order > 0) {
		return { action: "move", reason: "candidate-newer", currentPluginVersion: current.pluginVersion, candidatePluginVersion: candidate.pluginVersion };
	}
	return {
		action: "keep",
		reason: order === 0 ? "candidate-equals-current" : "current-newer",
		currentPluginVersion: current.pluginVersion,
		candidatePluginVersion: candidate.pluginVersion,
	};
}

/**
 * latest dist-tag 决策：只有 stable 可以前进；prerelease 永不移动 latest。
 * @param {string} candidatePluginVersion 本次插件版本
 * @param {string|null|undefined} currentLatestVersion 当前 dist-tags.latest
 */
export function latestDistTagDecision(candidatePluginVersion, currentLatestVersion) {
	if (!isPluginVersion(candidatePluginVersion)) {
		return { action: "manual", reason: "candidate-plugin-version-invalid", candidateChannel: null, currentVersion: null };
	}
	const parsed = parseSemver(candidatePluginVersion);
	const candidateChannel = parsed.prerelease.length === 0
		? "stable"
		: (parsed.prerelease[0] === "alpha" || parsed.prerelease[0] === "rc" ? parsed.prerelease[0] : "prerelease-other");
	if (candidateChannel !== "stable") {
		return { action: "keep", reason: "prerelease-never-moves-latest", candidateChannel, currentVersion: currentLatestVersion ?? null };
	}
	const currentText = currentLatestVersion === null || currentLatestVersion === undefined ? "" : String(currentLatestVersion);
	if (currentText === "") return { action: "move", reason: "latest-unset", candidateChannel, currentVersion: null };
	if (!isPluginVersion(currentText)) {
		return { action: "manual", reason: "latest-invalid", candidateChannel, currentVersion: currentText };
	}
	const order = compareSemver(candidatePluginVersion, currentText);
	if (order > 0) return { action: "move", reason: "stable-newer", candidateChannel, currentVersion: currentText };
	return { action: "keep", reason: order === 0 ? "latest-equals-candidate" : "latest-newer", candidateChannel, currentVersion: currentText };
}

/**
 * alpha/rc 插件 channel dist-tag 决策（设计稿 §5.2.7 的反回退要求）：
 * 候选插件版本必须与当前 channel 版本比较；只有候选**大于**当前才允许移动 channel。
 *   - 等于当前：keep（通道已在候选版本，发布/重跑无需回退）；
 *   - 小于当前：staging（用临时 staging tag 发布插件，**不移动** channel，防止回退）。
 * stable 的 latest 由 `latestDistTagDecision` 处理（只允许 stable 前进）。
 * @param {string} candidatePluginVersion
 * @param {string|null|undefined} currentChannelVersion
 */
export function channelDistTagDecision(candidatePluginVersion, currentChannelVersion) {
	if (!isPluginVersion(candidatePluginVersion)) {
		return { action: "manual", reason: "candidate-plugin-version-invalid", candidateVersion: null, currentVersion: currentChannelVersion ?? null };
	}
	const currentText = currentChannelVersion === null || currentChannelVersion === undefined ? "" : String(currentChannelVersion);
	if (currentText === "") {
		return { action: "move", reason: "channel-unset", candidateVersion: candidatePluginVersion, currentVersion: null };
	}
	if (!isPluginVersion(currentText)) {
		return { action: "manual", reason: "channel-invalid", candidateVersion: candidatePluginVersion, currentVersion: currentText };
	}
	const order = compareSemver(candidatePluginVersion, currentText);
	if (order > 0) return { action: "move", reason: "candidate-newer", candidateVersion: candidatePluginVersion, currentVersion: currentText };
	if (order === 0) return { action: "keep", reason: "candidate-equals-current", candidateVersion: candidatePluginVersion, currentVersion: currentText };
	return { action: "staging", reason: "channel-newer", candidateVersion: candidatePluginVersion, currentVersion: currentText };
}

/**
 * 发布后 dist-tag 校验。对 fully-published 的旧 tag 重跑**不要求**当前 channel 仍等于该版本，
 * 只要求指针未回退/未被本任务重新指回旧版。
 *
 * @param {{
 *   state?:string, pluginTag?:string, pluginVersion?:string, channelCurrent?:string|null,
 *   candidateCarrierVersion?:string, appDecision?:string, appBefore?:string|null, appCurrent?:string|null,
 *   latestDecision?:string, latestBefore?:string|null, latestNow?:string|null,
 * }} input
 */
export function verifyDistTagsAfterPublish(input = {}) {
	const {
		state = PUBLISH_STATES.FRESH,
		// issue #219 P1：fully-visible 但存在未闭合 intent 的「恢复」不是只读重跑，
		// 必须像正常发布一样校验 channel/latest/app 的目标值。
		recovery = false,
		pluginTag,
		pluginVersion,
		channelCurrent = null,
		channelDecision = "move",
		channelBefore = null,
		candidateCarrierVersion,
		appDecision = "move",
		appBefore = null,
		appCurrent = null,
		latestDecision = "keep",
		latestBefore = null,
		latestNow = null,
	} = input;
	const reasons = [];
	const fullyPublished = state === PUBLISH_STATES.FULLY_PUBLISHED && !recovery;
	const candidatePlugin = parseCarrierVersion(candidateCarrierVersion)?.pluginVersion ?? null;

	if (!fullyPublished && pluginTag && pluginTag !== "latest") {
		if (channelDecision === "staging") {
			// 候选版本不比当前 channel 新：插件以 staging tag 发布，alpha/rc channel 必须保持不变。
			const before = channelBefore === null || channelBefore === undefined ? "" : String(channelBefore);
			if ((channelCurrent === null || channelCurrent === undefined ? "" : String(channelCurrent)) !== before) {
				reasons.push(reason("channel-not-preserved", `${pluginTag}=${channelCurrent ?? "<unset>"} 应保持=${before || "<unset>"}`));
			}
		} else if (channelCurrent !== pluginVersion) {
			reasons.push(reason("channel-tag-mismatch", `${pluginTag}=${channelCurrent ?? "<unset>"} 期望=${pluginVersion}`));
		}
	}

	if (candidatePlugin !== null) {
		const app = appCurrent === null || appCurrent === undefined ? "" : String(appCurrent);
		const appParsed = parseCarrierVersion(app);
		if (appDecision === "move") {
			if (app !== candidateCarrierVersion) {
				reasons.push(reason("app-pointer-not-moved", `app=${app || "<unset>"} 期望=${candidateCarrierVersion}`));
			}
		} else if (fullyPublished) {
			if (appParsed === null) {
				reasons.push(reason("app-pointer-not-carrier", `app=${app || "<unset>"}`));
			} else if (compareSemver(appParsed.pluginVersion, candidatePlugin) < 0) {
				reasons.push(reason("app-pointer-rolled-back", `app=${app} 早于 ${candidatePlugin}`));
			}
		} else if (app !== (appBefore ?? "")) {
			reasons.push(reason("app-pointer-not-moved", `app=${app || "<unset>"} 应保持=${appBefore ?? "<unset>"}`));
		} else if (appParsed === null) {
			reasons.push(reason("app-pointer-not-carrier", `app=${app || "<unset>"}`));
		} else if (compareSemver(appParsed.pluginVersion, candidatePlugin) < 0) {
			reasons.push(reason("app-pointer-rolled-back", `app=${app} 早于 ${candidatePlugin}`));
		}
	}

	// 全发布旧 tag 重跑是**只读**的：不改任何 dist-tag，也不要求 latest 与旧 tag 有关系。
	// （设计稿 §11.2：旧 alpha.1 在 alpha.2 已发布后重跑不得要求当前 channel 等于 alpha.1。）
	if (!fullyPublished) {
		const latest = latestNow === null || latestNow === undefined ? "" : String(latestNow);
		if (latestDecision === "move") {
			if (latest !== pluginVersion) {
				reasons.push(reason("latest-not-advanced", `latest=${latest || "<unset>"} 期望=${pluginVersion}`));
			}
		} else {
			const before = latestBefore === null || latestBefore === undefined ? "" : String(latestBefore);
			if (latest !== before) {
				reasons.push(reason("latest-prerelease-moved", `latest=${latest || "<unset>"} 应保持=${before || "<unset>"}`));
			}
		}
	}
	return { ok: reasons.length === 0, reasons };
}

// ── 发布意图（submitted / unknown / published / failed）────────────────────────────

/** 校验单条发布意图。 */
export function validateReleaseIntent(intent) {
	const reasons = [];
	if (intent === null || typeof intent !== "object" || Array.isArray(intent)) {
		return { ok: false, reasons: [reason("release-intent-invalid", "intent 必须是对象")] };
	}
	const parsedTag = parseReleaseTag(intent.tag);
	if (parsedTag === null) reasons.push(reason("release-intent-invalid", `非法 tag: ${JSON.stringify(intent.tag)}`));
	if (!isPluginVersion(intent.pluginVersion)) reasons.push(reason("release-intent-invalid", `非法 pluginVersion: ${JSON.stringify(intent.pluginVersion)}`));
	if (parseCarrierVersion(intent.carrierVersion) === null) reasons.push(reason("release-intent-invalid", `非法 carrierVersion: ${JSON.stringify(intent.carrierVersion)}`));
	if (!isPositiveInteger(intent.build)) reasons.push(reason("release-intent-invalid", `非法 build: ${JSON.stringify(intent.build)}`));
	if (intent.integrity !== undefined && (typeof intent.integrity !== "string" || !INTEGRITY_RE.test(intent.integrity))) {
		reasons.push(reason("release-intent-invalid", `非法 integrity: ${JSON.stringify(intent.integrity)}`));
	}
	if (intent.pluginIntegrity !== undefined && (typeof intent.pluginIntegrity !== "string" || !INTEGRITY_RE.test(intent.pluginIntegrity))) {
		reasons.push(reason("release-intent-invalid", `非法 pluginIntegrity: ${JSON.stringify(intent.pluginIntegrity)}`));
	}
	if (intent.publishPhase !== undefined && !PUBLISH_PHASES.includes(intent.publishPhase)) {
		reasons.push(reason("release-intent-invalid", `非法 publishPhase: ${JSON.stringify(intent.publishPhase)}`));
	}
	if (intent.publishRequestedAt !== undefined && typeof intent.publishRequestedAt !== "string") {
		reasons.push(reason("release-intent-invalid", `非法 publishRequestedAt: ${JSON.stringify(intent.publishRequestedAt)}`));
	}
	if (!INTENT_STATUSES.includes(intent.status)) reasons.push(reason("release-intent-status-invalid", JSON.stringify(intent.status)));
	return { ok: reasons.length === 0, reasons };
}

/**
 * 未关闭意图（submitted/carrier-published/unknown）。
 * @param {object|null} policy
 */
export function openReleaseIntents(policy) {
	return (Array.isArray(policy?.intents) ? policy.intents : []).filter((intent) => OPEN_INTENT_STATUSES.includes(intent.status));
}

/**
 * 阻断后续分配/发布规则（设计稿 §5.4/§5.5，issue #219 扩展）：
 *   - `unknown` / `publishing` 默认阻断（连同一 tag 重跑也阻断）；只有调用方显式
 *     `resumeUnknown: true`（对应 workflow_dispatch 的 `resume_unknown` + 必填理由）才放行
 *     **同一 tag**。两者都表示「请求结果未确认」，恢复前必须有 registry 复核或人工证据；
 *   - `submitted`（请求从未发出）与 `carrier-published`（半发布）允许同一 tag 无条件续跑；
 *   - 其它 tag 的未关闭意图阻断新发布会话。
 * `excludeTag` 用于「fully-visible 未完成会话恢复」：恢复自身 tag 的 open intent 可以存在，
 * 但**其它 tag** 的未决意图仍必须阻断（恢复会写 dist-tag/台账，不能绕过全局未决阻断）。
 * @param {object|null} policy
 * @param {{tag?:string|null, resumeUnknown?:boolean, excludeTag?:string|null}} [options]
 */
export function assertNoOpenReleaseIntents(policy, { tag = null, resumeUnknown = false, excludeTag = null } = {}) {
	const reasons = [];
	for (const intent of openReleaseIntents(policy)) {
		if (excludeTag !== null && intent.tag === excludeTag) continue;
		const sameTag = tag !== null && intent.tag === tag;
		if (intent.status === "unknown" || intent.status === "publishing") {
			if (resumeUnknown && sameTag) continue;
			const code = intent.status === "publishing" ? "release-intent-publishing" : "release-intent-unknown";
			const detail = intent.status === "publishing"
				? `${intent.tag}（${intent.pluginVersion}/${intent.carrierVersion}）上次 publish 请求结果未确认（publishing）；需显式 resume_unknown 或先完成 registry 复核`
				: `${intent.tag}（${intent.pluginVersion}/${intent.carrierVersion}）等待人工确认`;
			reasons.push(reason(code, detail));
			continue;
		}
		if (!sameTag) {
			reasons.push(reason("release-intent-open", `${intent.tag}（${intent.status}）未关闭，不得开始新的分配/发布`));
		}
	}
	return { ok: reasons.length === 0, reasons };
}

/** 无法确认发布结果时的稳定 reason（CI 在 unknown 状态下输出）。 */
export function unknownPublishReason(intent, detail = "") {
	return reason("release-visibility-unknown", `${intent?.tag ?? "<tag>"} 提交后可见性未确认${detail ? `：${detail}` : ""}`);
}

/**
 * 记录发布意图（提交 registry **之前**）。同 tag 已有未关闭意图时：
 *   - 内容一致 → 幂等返回原策略；
 *   - 内容不同 → fail-closed（不得覆盖）。
 * 同 tag 的最近意图已 published 时拒绝重复发布会话（版本已发布）。
 * @returns {{ok:boolean, policy:object|null, reasons:object[], changed:boolean, intent?:object}}
 */
export function applyReleaseIntent(policy, input) {
	const validation = validateBuildPolicy(policy);
	if (!validation.ok) return { ok: false, policy: null, reasons: validation.reasons, changed: false };
	const candidate = {
		tag: input?.tag,
		pluginVersion: input?.pluginVersion,
		carrierVersion: input?.carrierVersion,
		build: input?.build,
		integrity: input?.integrity,
		pluginIntegrity: input?.pluginIntegrity,
		status: input?.status ?? "submitted",
		createdAt: input?.createdAt ?? new Date().toISOString(),
	};
	if (candidate.integrity === undefined) delete candidate.integrity;
	if (candidate.pluginIntegrity === undefined) delete candidate.pluginIntegrity;
	const intentValidation = validateReleaseIntent(candidate);
	if (!intentValidation.ok) return { ok: false, policy: null, reasons: intentValidation.reasons, changed: false };
	const intents = Array.isArray(policy.intents) ? policy.intents : [];
	const existing = [...intents].reverse().find((intent) => intent.tag === candidate.tag);
	if (existing && OPEN_INTENT_STATUSES.includes(existing.status)) {
		const same = existing.pluginVersion === candidate.pluginVersion
			&& existing.carrierVersion === candidate.carrierVersion
			&& existing.build === candidate.build
			&& (existing.integrity ?? null) === (candidate.integrity ?? null)
			&& (existing.pluginIntegrity ?? null) === (candidate.pluginIntegrity ?? null);
		if (same) return { ok: true, policy, reasons: [], changed: false, intent: existing };
		return {
			ok: false,
			policy: null,
			reasons: [reason("release-intent-conflict", `${candidate.tag} 已有未关闭意图（${existing.pluginVersion} build ${existing.build}）`)],
			changed: false,
		};
	}
	if (existing && existing.status === "published") {
		return {
			ok: false,
			policy: null,
			reasons: [reason("release-intent-conflict", `${candidate.tag} 已标记 published，禁止重复发布会话`)],
			changed: false,
		};
	}
	const nextPolicy = { ...policy, intents: [...intents, candidate] };
	return { ok: true, policy: nextPolicy, reasons: [], changed: true, intent: candidate };
}

/**
 * 更新发布意图状态（unknown/carrier-published/published/failed）。必须已有该 tag 的发布意图；
 * 不允许凭空创建缺少 tag/plugin/carrier/build 的非法意图（fail-closed）。
 * 迁移只允许 `INTENT_STATUS_TRANSITIONS` 中的路径（同状态幂等）；终态不可再迁移。
 * @returns {{ok:boolean, policy:object|null, reasons:object[], changed:boolean}}
 */
export function markReleaseIntent(policy, {
	tag,
	status,
	note = "",
	integrity = null,
	updatedAt = new Date().toISOString(),
	publishPhase = null,
	publishRequestedAt = null,
	pluginIntegrity = null,
} = {}) {
	const validation = validateBuildPolicy(policy);
	if (!validation.ok) return { ok: false, policy: null, reasons: validation.reasons, changed: false };
	const markable = INTENT_STATUSES;
	if (!markable.includes(status)) {
		return { ok: false, policy: null, reasons: [reason("release-intent-status-invalid", String(status))], changed: false };
	}
	if (integrity !== null && integrity !== undefined && (typeof integrity !== "string" || !INTEGRITY_RE.test(integrity))) {
		return { ok: false, policy: null, reasons: [reason("release-intent-invalid", `非法 integrity: ${JSON.stringify(integrity)}`)], changed: false };
	}
	if (publishPhase !== null && publishPhase !== undefined && !PUBLISH_PHASES.includes(publishPhase)) {
		return { ok: false, policy: null, reasons: [reason("release-intent-invalid", `非法 publishPhase: ${JSON.stringify(publishPhase)}`)], changed: false };
	}
	if (pluginIntegrity !== null && pluginIntegrity !== undefined && (typeof pluginIntegrity !== "string" || !INTEGRITY_RE.test(pluginIntegrity))) {
		return { ok: false, policy: null, reasons: [reason("release-intent-invalid", `非法 pluginIntegrity: ${JSON.stringify(pluginIntegrity)}`)], changed: false };
	}
	const intents = (Array.isArray(policy.intents) ? policy.intents : []).map((intent) => ({ ...intent }));
	let index = -1;
	for (let cursor = intents.length - 1; cursor >= 0; cursor -= 1) {
		if (intents[cursor].tag === tag) { index = cursor; break; }
	}
	if (index === -1) {
		// 不允许凭空创建非法意图（缺 tag/plugin/carrier/build）；人工补记必须先有完整记录。
		return { ok: false, policy: null, reasons: [reason("release-intent-missing", String(tag))], changed: false };
	}
	const current = intents[index];
	// `publishing` 必须记录产物阶段；否则无法区分「carrier 请求未确认」与「插件请求未确认」。
	let resolvedPhase = publishPhase ?? current.publishPhase ?? null;
	if (status === "publishing") {
		if (resolvedPhase === null) {
			return {
				ok: false,
				policy: null,
				reasons: [reason("release-intent-publish-phase-required", `${tag} 写入 publishing 必须带 publishPhase（carrier/plugin）`)],
				changed: false,
			};
		}
	}
	if (current.status === status) {
		return { ok: true, policy, reasons: [], changed: false };
	}
	if (!intentStatusTransitionAllowed(current.status, status)) {
		const detail = TERMINAL_INTENT_STATUSES.includes(current.status)
			? `${tag} 已处于终态 ${current.status}，不允许 ${current.status} -> ${status}`
			: `${tag} 不允许 ${current.status} -> ${status}`;
		return {
			ok: false,
			policy: null,
			reasons: [reason("release-intent-transition-invalid", detail)],
			changed: false,
		};
	}
	intents[index] = {
		...current,
		status,
		note: note || current.note,
		updatedAt,
		...(integrity !== null && integrity !== undefined ? { integrity } : {}),
		...(pluginIntegrity !== null && pluginIntegrity !== undefined ? { pluginIntegrity } : {}),
		...(status === "publishing"
			? {
				publishPhase: resolvedPhase,
				publishRequestedAt: publishRequestedAt ?? new Date().toISOString(),
			}
			: {}),
	};
	const nextPolicy = { ...policy, intents };
	return { ok: true, policy: nextPolicy, reasons: [], changed: true };
}

/** 是否有任何未关闭意图（CI 发布前置门禁用）。 */
export function hasOpenReleaseIntents(policy) {
	return openReleaseIntents(policy).length > 0;
}

// ── 迟到复核 / 中断恢复的纯判定（P2-2 + issue #219 P1）────────────────────────────

/**
 * 可作为「明确拒绝」的外部证据（npm publish 错误码）。
 * 只在这些码被记录、且 registry 没有任何接受痕迹时才允许收敛为 `failed`。
 */
export const DEFINITIVE_REJECTION_CODES = Object.freeze([
	"E401", "E402", "E403", "E404", "E413", "E422", "EOTP", "ENEEDAUTH",
]);

/**
 * 用只读 registry 证据把一条 `unknown`（或中断残留的 `publishing`）发布意图收敛为确定结论：
 *
 * **缺席不是证据**：`versions` 与 `time` 都没有版本条目只是「当前看到的负面快照」，
 * 事故已证明 accepted-not-visible 可以持续 40 分钟，因此 absence 一律 `inconclusive`，
 * 绝不写 `failed`（终态会解除全局阻断并允许重发，正是要避免的）。
 *
 * 只有可核验的 definitive 证据才允许收敛：
 *   - 插件 + carrier 均可见：`dist.integrity` 与意图记录一致（或意图未记录）→ `published`；
 *     integrity **不一致** → `failed`：npm 版本不可变，说明该版本承载的内容不是本次意图
 *     记录的那份构建，本 tag 不可能再以原内容发布（继续保留 unknown 只会永久阻断且无出路；
 *     标记 failed 后必须重新分配版本，不能复用该版本）。
 *   - 只有 carrier 可见 → `carrier-published`（半发布，可走 resume 续跑插件）。
 *   - 只有插件可见 → `manual`（插件先于载体的异常组合，不自动收敛）。
 *   - 都不可见，但 `time` 已有任一版本条目 → `inconclusive`（已接受未收敛，继续等）。
 *   - 都不可见，记录到明确 npm 拒绝码（DEFINITIVE_REJECTION_CODES）**且有可核验证据**
 *     （`rejectionEvidence`，如日志行/时间戳）且 `time` 可读 → `failed`；
 *     缺证据 → `manual`；`time` 不可读 → `inconclusive`。
 *   - 都不可见、无 time、无拒绝证据 → `inconclusive`（缺席不等于未接受）。
 *   - `time` 读不到 → `inconclusive`（证据不足）。
 *
 * 本函数零网络、零写入；调用方（tools/recheck-release-intent.mjs）决定是否写台账。
 *
 * @param {{
 *   intent: object|null,
 *   visibleVersions?: string[],
 *   carrierIntegrity?: string|null,
 *   versionTimes?: Record<string,string>|null,
 *   rejectionCode?: string|null,
 *   rejectionEvidence?: string|null,
 * }} input
 * @returns {{
 *   ok: boolean, conclusion: "published"|"carrier-published"|"failed"|"inconclusive"|"manual"|"not-unknown",
 *   markStatus: "published"|"carrier-published"|"failed"|null, integrity: string|null,
 *   pluginVisible: boolean, carrierVisible: boolean,
 *   visibility: {carrier: string|null, plugin: string|null}, reasons: object[],
 * }}
 */
export function reconcileUnknownReleaseIntent({
	intent,
	visibleVersions = [],
	carrierIntegrity = null,
	versionTimes = null,
	rejectionCode = null,
	rejectionEvidence = null,
} = {}) {
	const empty = {
		ok: false,
		conclusion: "manual",
		markStatus: null,
		integrity: null,
		pluginVisible: false,
		carrierVisible: false,
		visibility: { carrier: null, plugin: null },
	};
	if (intent === null || typeof intent !== "object" || Array.isArray(intent)) {
		return { ...empty, reasons: [reason("release-intent-invalid", "缺少发布意图")] };
	}
	const validation = validateReleaseIntent(intent);
	if (!validation.ok) return { ...empty, reasons: validation.reasons };
	if (intent.status !== "unknown" && intent.status !== "publishing") {
		return {
			...empty,
			conclusion: "not-unknown",
			reasons: [reason("release-intent-not-unknown", `${intent.tag} 当前状态 ${String(intent.status)}，只有 unknown/publishing 需要迟到复核`)],
		};
	}
	const versions = Array.isArray(visibleVersions) ? visibleVersions.map(String) : [];
	const pluginVisible = versions.includes(intent.pluginVersion);
	const carrierVisible = versions.includes(intent.carrierVersion);
	const expectedIntegrity = typeof intent.integrity === "string" ? intent.integrity : null;
	const observedIntegrity = typeof carrierIntegrity === "string" && carrierIntegrity !== "" ? carrierIntegrity : null;
	const times = versionTimes !== null && typeof versionTimes === "object" && !Array.isArray(versionTimes) ? versionTimes : null;
	const rejection = typeof rejectionCode === "string" ? rejectionCode.trim().toUpperCase() : "";
	const carrierVisibility = classifyRegistryVisibility({
		visible: carrierVisible,
		versionTime: times?.[intent.carrierVersion] ?? null,
		packageTimeAvailable: times !== null,
	});
	const pluginVisibility = classifyRegistryVisibility({
		visible: pluginVisible,
		versionTime: times?.[intent.pluginVersion] ?? null,
		packageTimeAvailable: times !== null,
	});
	const base = {
		pluginVisible,
		carrierVisible,
		visibility: { carrier: carrierVisibility, plugin: pluginVisibility },
		integrity: observedIntegrity,
		rejectionCode: rejection || null,
	};

	if (pluginVisible && carrierVisible) {
		// R3：旧 intent 未记录 expected integrity 时不能仅凭 registry 可见就判 published。
		// 没有期望值就无法证明 registry 内容就是本次构建；一律 manual，保持 unknown/阻断。
		if (expectedIntegrity === null) {
			return {
				...base,
				ok: false,
				conclusion: "manual",
				markStatus: null,
				reasons: [reason("release-intent-integrity-missing", `${intent.tag} 的 intent 未记录期望 integrity（registry observed=${JSON.stringify(observedIntegrity)}）；需人工核验后手动收敛`)],
			};
		}
		if (observedIntegrity === null) {
			return {
				...base,
				ok: false,
				conclusion: "manual",
				markStatus: null,
				reasons: [reason("carrier-integrity-missing", `${intent.carrierVersion} 可见但读不到 dist.integrity，无法确认身份`)],
			};
		}
		if (expectedIntegrity !== null && observedIntegrity !== expectedIntegrity) {
			// 不得自动写 failed：failed 允许同 tag 新建意图，会解除全局阻断并复用同一 tag。
			// 内容冲突只能人工审计（版本不可变 → 需新版本），保持 unknown/阻断。
			return {
				...base,
				ok: false,
				conclusion: "manual",
				markStatus: null,
				reasons: [reason("carrier-integrity-mismatch", `${intent.carrierVersion}: registry=${observedIntegrity} intent=${expectedIntegrity}（npm 版本不可变，已发布内容不是本次构建；不得写 failed/复用该 tag，需人工审计并重新分配版本）`)],
			};
		}
		return { ...base, ok: true, conclusion: "published", markStatus: "published", reasons: [] };
	}
	if (carrierVisible) {
		// 只有 carrier 可见不能证明「插件请求未发出」：attempt 必须明确是 carrier 阶段。
		if (intent.publishPhase !== "carrier") {
			return {
				...base,
				ok: false,
				conclusion: "inconclusive",
				markStatus: null,
				reasons: [reason("release-attempt-phase-unresolved", `只有 carrier 可见，但 attempt=${intent.status}/${intent.publishPhase ?? "未记录"} 不能证明插件请求未发出；保持阻断，需人工证据`)],
			};
		}
		return { ...base, ok: true, conclusion: "carrier-published", markStatus: "carrier-published", reasons: [] };
	}
	if (pluginVisible) {
		return {
			...base,
			ok: false,
			conclusion: "manual",
			markStatus: null,
			reasons: [reason("publish-state-inconsistent", "插件已可见但配对 carrier 不可见：不得自动收敛，需人工处理")],
		};
	}
	if (carrierVisibility === VISIBILITY_STATES.ACCEPTED_NOT_VISIBLE || pluginVisibility === VISIBILITY_STATES.ACCEPTED_NOT_VISIBLE) {
		return {
			...base,
			ok: false,
			conclusion: "inconclusive",
			markStatus: null,
			reasons: [reason("release-visibility-pending", `registry time 已有版本条目（carrier=${carrierVisibility} plugin=${pluginVisibility}），继续等待而不是判未发布`)],
		};
	}
	if (times === null) {
		return {
			...base,
			ok: false,
			conclusion: "inconclusive",
			markStatus: null,
			reasons: [reason("release-visibility-evidence-insufficient", `无法读取 registry time（carrier=${carrierVisibility} plugin=${pluginVisibility}），不得把超时/伪空 time 当作未发布`)],
		};
	}
	if (rejection !== "" && DEFINITIVE_REJECTION_CODES.includes(rejection)) {
		// R4：拒绝码必须配合可核验证据（日志匹配/时间戳），不能只凭人工字符串 + 空 time 写 failed。
		if (typeof rejectionEvidence !== "string" || rejectionEvidence.trim() === "") {
			return {
				...base,
				ok: false,
				conclusion: "manual",
				markStatus: null,
				reasons: [reason("release-rejection-evidence-missing", `code=${rejection} 缺少可核验证据（npm 日志/时间戳），不得写 failed`)],
			};
		}
		return {
			...base,
			ok: true,
			conclusion: "failed",
			markStatus: "failed",
			reasons: [reason("release-visibility-authoritatively-rejected", `npm publish 明确拒绝 code=${rejection}，证据=${rejectionEvidence}；registry 无接受痕迹，版本未被接受`)],
		};
	}
	if (times !== null) {
		// versions 与 time 均无条目只是**负面快照**，不是「确认未接受」：保持 unknown 等人工复核。
		return {
			...base,
			ok: false,
			conclusion: "inconclusive",
			markStatus: null,
			reasons: [reason("release-visibility-absence-inconclusive", "registry versions/time 均无该版本条目：缺席只是负面快照，不等于未接受；保持 unknown，需人工/等待复核")],
		};
	}
	return {
		...base,
		ok: false,
		conclusion: "inconclusive",
		markStatus: null,
		reasons: [reason("release-visibility-evidence-insufficient", `无法读取 registry time（carrier=${carrierVisibility} plugin=${pluginVisibility}），不得把超时当作未发布`)],
	};
}
