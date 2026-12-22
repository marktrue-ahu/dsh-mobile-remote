#!/usr/bin/env node
// 发布政策（issue #43 / ADR 0025 / docs/design/alpha-release-global-build.md rev.3）的**纯判定**实现。
//
// 本模块零网络、零文件、零 git：只接收已经取到的数据（build-policy 文本、npm 元数据、
// 本地版本号），返回 `{ok, reasons[], ...}` 或稳定的决策对象。调用方负责：
//   - tools/release/next-build.mjs          分配端（只读 git/npm 适配器）
//   - tools/release/prepare-release.mjs     原子 bump
//   - tools/release/release-meta-bootstrap.mjs  迁移种子
//   - tools/release/release-gate.mjs        CI 预检 / 发布意图 / 指针校验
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
//   - 未确认发布（submitted/unknown intent）阻断后续分配与发布；unknown 必须人工恢复。

import crypto from "node:crypto";

export const RELEASE_META_BRANCH = "release-meta";
export const RELEASE_META_PATH = "build-policy.json";
export const BUILD_POLICY_SCHEMA = 1;
/** 迁移水位种子值（设计稿 §12：develop 迁移时 build 32）。 */
export const MIGRATION_WATERMARK = 32;

/** 发布意图状态。submitted/unknown 为未关闭；published/failed 为已确认。 */
export const INTENT_STATUSES = Object.freeze(["submitted", "unknown", "published", "failed"]);
export const OPEN_INTENT_STATUSES = Object.freeze(["submitted", "unknown"]);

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
	const fullyPublished = state === PUBLISH_STATES.FULLY_PUBLISHED;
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

// ── #220 S1-3：人工核销证据（failed 终态必须绑定证据）──────────────────────────────

export const MANUAL_EVIDENCE_SCHEMA = 1;
const MANUAL_EVIDENCE_TEXT_MAX = 200;
const RFC3339_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

export function isRfc3339Utc(value) {
	if (typeof value !== "string" || !RFC3339_UTC_RE.test(value)) return false;
	const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(value);
	if (!match) return false;
	const [, year, month, day, hour, minute, second] = match.map(Number);
	if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return false;
	return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function boundedText(value) {
	return typeof value === "string" && value.trim() !== "" && value.length <= MANUAL_EVIDENCE_TEXT_MAX;
}

/** 递归键序稳定的 JSON（证据摘要必须与键顺序无关）。 */
function stableJson(value) {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

/** 人工核销证据的 sha256（只落摘要，绝不把原始证据/日志写进 release-meta）。 */
export function manualEvidenceDigest(evidence) {
	return crypto.createHash("sha256").update(stableJson(evidence)).digest("hex");
}

/**
 * 校验「人工核销证据」（docs/10-release.md §10.3、#220 S1-3）。
 *
 * `failed` 是**终态**：写下去就解除了该 tag 的阻断。因此必须绑定可审计证据，而不是
 * 「操作者说没发」：
 *   - kind：`no-dispatch`（受信执行器证明两端从未发出）或 `not-accepted`（registry 权威拒绝）；
 *   - observedAt：真实 RFC3339 UTC；
 *   - operator / authority：非空短文本（谁、依据什么渠道）；
 *   - registry.carrierVisible / registry.pluginVisible：必须显式为 false；任一为 true 说明
 *     已有正证据（版本可见），此时不得写 failed 解阻断，只能走 published 或人工核销。
 *
 * 注意：本证据**是审计绑定，不是密码学证明**；真正的「未发」证明要等 S2 的 attempt ledger，
 * 在此之前宁可按 evidence 缺失阻断（manual），也不接受空口 failed。
 *
 * @returns {{ok:boolean, reasons:object[], evidence:object|null, digest:string|null}}
 */
export function validateManualEvidence(evidence) {
	const reasons = [];
	if (evidence === null || typeof evidence !== "object" || Array.isArray(evidence)) {
		return { ok: false, reasons: [reason("manual-evidence-missing", "failed 必须提供证据文件（--evidence）")], evidence: null, digest: null };
	}
	if (evidence.schema !== MANUAL_EVIDENCE_SCHEMA) {
		reasons.push(reason("manual-evidence-invalid", `schema=${JSON.stringify(evidence.schema)} 期望=${MANUAL_EVIDENCE_SCHEMA}`));
	}
	// #220 S1.5：第三种证据是「发布 run 证明插件步骤从未开始」——carrier 可以已经可见，
	// 所以不能沿用「两端都不可见」的规则；但插件必须不可见，且 run 证据字段齐全。
	if (!["no-dispatch", "not-accepted", "run-plugin-not-dispatched"].includes(evidence.kind)) {
		reasons.push(reason("manual-evidence-invalid", `kind=${JSON.stringify(evidence.kind)} 只接受 no-dispatch/not-accepted/run-plugin-not-dispatched`));
	}
	if (!isRfc3339Utc(evidence.observedAt)) {
		reasons.push(reason("manual-evidence-invalid", `observedAt=${JSON.stringify(evidence.observedAt)} 必须是 RFC3339 UTC`));
	}
	if (!boundedText(evidence.operator)) reasons.push(reason("manual-evidence-invalid", "operator 必填（≤200 字符）"));
	if (!boundedText(evidence.authority)) reasons.push(reason("manual-evidence-invalid", "authority 必填（依据的权威渠道，≤200 字符）"));
	const registry = evidence.registry;
	const runKind = evidence.kind === "run-plugin-not-dispatched";
	if (registry === null || typeof registry !== "object" || Array.isArray(registry)) {
		reasons.push(reason("manual-evidence-invalid", "registry 必须是 {carrierVisible, pluginVisible}"));
	} else if (runKind) {
		// run 证据形态只要求插件不可见（carrier 已发是正常形态）。
		if (registry.pluginVisible !== false) {
			reasons.push(reason(
				"manual-evidence-conflict",
				`registry 观测到插件可见（pluginVisible=${JSON.stringify(registry.pluginVisible)}）：插件已发就不存在「未发」证据，只能走 published`,
			));
		}
		if (typeof registry.carrierVisible !== "boolean") {
			reasons.push(reason("manual-evidence-invalid", "registry.carrierVisible 必须是布尔值"));
		}
		const run = evidence.runEvidence;
		if (run === null || typeof run !== "object" || Array.isArray(run)) {
			reasons.push(reason("manual-evidence-invalid", "run-plugin-not-dispatched 必须带 runEvidence"));
		} else {
			if (typeof run.bundleDigest !== "string" || !/^[0-9a-f]{64}$/.test(run.bundleDigest)) {
				reasons.push(reason("manual-evidence-invalid", `runEvidence.bundleDigest 非法: ${JSON.stringify(run.bundleDigest)}`));
			}
			if (run.verdict !== "plugin-not-dispatched") {
				reasons.push(reason("manual-evidence-invalid", `runEvidence.verdict=${JSON.stringify(run.verdict)} 必须是 plugin-not-dispatched`));
			}
			if (!isPositiveInteger(run.runId)) reasons.push(reason("manual-evidence-invalid", `runEvidence.runId 非法: ${JSON.stringify(run.runId)}`));
			if (typeof run.repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(run.repo)) {
				reasons.push(reason("manual-evidence-invalid", `runEvidence.repo 非法: ${JSON.stringify(run.repo)}`));
			}
			if (typeof run.headSha !== "string" || !/^[0-9a-f]{40,64}$/.test(run.headSha)) {
				reasons.push(reason("manual-evidence-invalid", `runEvidence.headSha 非法: ${JSON.stringify(run.headSha)}`));
			}
			if (typeof run.tagCommitOid !== "string" || run.tagCommitOid !== run.headSha) {
				reasons.push(reason("manual-evidence-invalid", "runEvidence.headSha 必须等于 tagCommitOid"));
			}
			// 「生产只认 gh-api」由出口 CLI 判定（--allow-fixture-evidence 仅供复盘/测试）；
			// 这里只要求来源字段存在且是本模块认识的两种，避免记录无出处的证据。
			if (run.evidenceSource !== "gh-api" && run.evidenceSource !== "fixture") {
				reasons.push(reason("manual-evidence-invalid", `runEvidence.evidenceSource=${JSON.stringify(run.evidenceSource)} 非法`));
			}
		}
	} else if (registry.carrierVisible !== false || registry.pluginVisible !== false) {
		reasons.push(reason(
			"manual-evidence-conflict",
			`registry 观测到可见版本（carrier=${JSON.stringify(registry.carrierVisible)} plugin=${JSON.stringify(registry.pluginVisible)}）：有正证据时不得写 failed，只能按 §10.3 走 published 或人工核销`,
		));
	}
	if (reasons.length > 0) return { ok: false, reasons, evidence: null, digest: null };
	const normalized = {
		schema: MANUAL_EVIDENCE_SCHEMA,
		kind: evidence.kind,
		observedAt: evidence.observedAt,
		operator: evidence.operator,
		authority: evidence.authority,
		registry: {
			carrierVisible: evidence.registry.carrierVisible === true,
			pluginVisible: false,
		},
		...(runKind ? {
			runEvidence: {
				bundleDigest: evidence.runEvidence.bundleDigest,
				verdict: evidence.runEvidence.verdict,
				runId: evidence.runEvidence.runId,
				repo: evidence.runEvidence.repo,
				headSha: evidence.runEvidence.headSha,
				tagCommitOid: evidence.runEvidence.tagCommitOid,
				evidenceSource: evidence.runEvidence.evidenceSource,
				collectedAt: evidence.runEvidence.collectedAt ?? "",
			},
		} : {}),
	};
	return { ok: true, reasons: [], evidence: normalized, digest: manualEvidenceDigest(normalized) };
}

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
	if (!INTENT_STATUSES.includes(intent.status)) reasons.push(reason("release-intent-status-invalid", JSON.stringify(intent.status)));
	// #220 S1.5 新增可选字段（schema 1 兼容：旧读者忽略未知字段，新读者据此做身份/审计）：
	// - pluginContentSha256：发布前封存的插件内容标识（来自 dist/manifest.json）；
	// - appVersion：封存的 App 版本（X.Y.Z+N）；
	// - runId/runAttempt：写入意图的 CI run 坐标（审计用，不参与安全判定）；
	// - recovery：恢复出口的消耗记录（一次性判定，见 attachRecovery）。
	if (intent.pluginContentSha256 !== undefined && (typeof intent.pluginContentSha256 !== "string" || !/^[0-9a-f]{64}$/.test(intent.pluginContentSha256))) {
		reasons.push(reason("release-intent-invalid", `非法 pluginContentSha256: ${JSON.stringify(intent.pluginContentSha256)}`));
	}
	if (intent.appVersion !== undefined && parseAppVersion(intent.appVersion)?.build == null) {
		reasons.push(reason("release-intent-invalid", `非法 appVersion: ${JSON.stringify(intent.appVersion)}`));
	}
	if (intent.runId !== undefined && !isPositiveInteger(intent.runId)) {
		reasons.push(reason("release-intent-invalid", `非法 runId: ${JSON.stringify(intent.runId)}`));
	}
	if (intent.runAttempt !== undefined && !isPositiveInteger(intent.runAttempt)) {
		reasons.push(reason("release-intent-invalid", `非法 runAttempt: ${JSON.stringify(intent.runAttempt)}`));
	}
	if (intent.commitSha !== undefined && (typeof intent.commitSha !== "string" || !/^[0-9a-f]{40}$/.test(intent.commitSha))) {
		reasons.push(reason("release-intent-invalid", `非法 commitSha: ${JSON.stringify(intent.commitSha)}`));
	}
	if (intent.ledger !== undefined && intent.ledger !== LEDGER_VERSION) {
		reasons.push(reason("release-intent-invalid", `ledger=${JSON.stringify(intent.ledger)} 只支持 ${LEDGER_VERSION}`));
	}
	if (intent.sealed !== undefined) {
		const sealed = intent.sealed;
		const validEntry = (entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry)
			&& typeof entry.sri === "string" && INTEGRITY_RE.test(entry.sri)
			&& typeof entry.sha256 === "string" && /^[0-9a-f]{64}$/.test(entry.sha256)
			&& isPositiveInteger(entry.bytes);
		if (sealed === null || typeof sealed !== "object" || Array.isArray(sealed)
			|| !validEntry(sealed.carrier) || !validEntry(sealed.plugin)) {
			reasons.push(reason("release-intent-invalid", "sealed 必须是 {carrier:{sri,sha256,bytes},plugin:{...}}"));
		}
	}
	for (const arm of Array.isArray(intent.arms) ? intent.arms : []) {
		const armValidation = validateArm(arm);
		if (!armValidation.ok) reasons.push(...armValidation.reasons);
	}
	if (intent.arms !== undefined && !Array.isArray(intent.arms)) reasons.push(reason("release-intent-invalid", "arms 必须是数组"));
	if (intent.verified !== undefined) {
		if (!Array.isArray(intent.verified) || intent.verified.some((entry) => entry === null || typeof entry !== "object" || !ARM_KINDS.includes(entry.kind) || typeof entry.sri !== "string" || !INTEGRITY_RE.test(entry.sri))) {
			reasons.push(reason("release-intent-invalid", "verified 必须是 [{kind,sri,...}]"));
		}
	}
	if (intent.recovery !== undefined) {
		const recovery = intent.recovery;
		const validEntry = (entry) => entry !== null && typeof entry === "object"
			&& (typeof entry.permit === "string" || typeof entry.bundleDigest === "string");
		if (recovery === null || typeof recovery !== "object" || Array.isArray(recovery)
			|| !Array.isArray(recovery.history)
			|| recovery.history.some((entry) => !validEntry(entry))) {
			reasons.push(reason("release-intent-invalid", "recovery 必须是 {history:[{permit|bundleDigest,...}]}"));
		}
	}
	return { ok: reasons.length === 0, reasons };
}

/** 未关闭意图（submitted/unknown）。 */
export function openReleaseIntents(policy) {
	return (Array.isArray(policy?.intents) ? policy.intents : []).filter((intent) => OPEN_INTENT_STATUSES.includes(intent.status));
}

/**
 * 阻断后续分配/发布规则（设计稿 §5.4/§5.5）：
 *   - 任何 unknown 意图（无论哪个 tag）都阻断，必须人工恢复；
 *   - 其它 tag 的 submitted 意图阻断新发布会话；
 *   - 当前 tag 自己的 submitted 意图允许续跑同一次会话（不是“后续发布”）。
 * @param {object|null} policy
 * @param {{tag?:string}} [options]
 */
export function assertNoOpenReleaseIntents(policy, { tag = null } = {}) {
	const reasons = [];
	for (const intent of openReleaseIntents(policy)) {
		if (intent.status === "unknown") {
			reasons.push(reason("release-intent-unknown", `${intent.tag}（${intent.pluginVersion}/${intent.carrierVersion}）等待人工确认`));
			continue;
		}
		if (tag === null || intent.tag !== tag) {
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
		status: input?.status ?? "submitted",
		createdAt: input?.createdAt ?? new Date().toISOString(),
	};
	// #220 S1.5：发布前封存的坐标（manifest 内容标识 / App 版本）与 CI run 坐标必须随意图保存，
	// 否则恢复出口无法核「已发布 carrier 的字节与内容标识是否就是当初封存的那一份」。
	for (const key of ["pluginContentSha256", "appVersion", "runId", "runAttempt", "ledger", "sealed"]) {
		if (input?.[key] !== undefined) candidate[key] = input[key];
	}
	if (candidate.integrity === undefined) delete candidate.integrity;
	const intentValidation = validateReleaseIntent(candidate);
	if (!intentValidation.ok) return { ok: false, policy: null, reasons: intentValidation.reasons, changed: false };
	const intents = Array.isArray(policy.intents) ? policy.intents : [];
	const existing = [...intents].reverse().find((intent) => intent.tag === candidate.tag);
	if (existing && OPEN_INTENT_STATUSES.includes(existing.status)) {
		const same = existing.pluginVersion === candidate.pluginVersion
			&& existing.carrierVersion === candidate.carrierVersion
			&& existing.build === candidate.build
			&& (existing.integrity ?? null) === (candidate.integrity ?? null)
			&& (existing.pluginContentSha256 ?? null) === (candidate.pluginContentSha256 ?? null)
			&& (existing.appVersion ?? null) === (candidate.appVersion ?? null);
		if (same) return { ok: true, policy, reasons: [], changed: false, intent: existing };
		return {
			ok: false,
			policy: null,
			reasons: [reason("release-intent-conflict", `${candidate.tag} 已有未关闭意图（${existing.pluginVersion} build ${existing.build}）`)],
			changed: false,
		};
	}
	if (existing && (existing.status === "published" || existing.status === "failed")) {
		// #220 S1.5：npm 版本不可复用——同一 tag 一旦进入终态（published/failed），
		// 就不允许再建新意图。原实现允许 failed 之后为同 tag 追加意图，等于给
		// 「换字节重发同一版本」留了后门。继续发布请用新版本/新 tag。
		return {
			ok: false,
			policy: null,
			reasons: [reason("release-intent-tag-consumed", `${candidate.tag} 已有终态意图（${existing.status}）：同一 tag/版本不得复用，请分配新版本`)],
			changed: false,
		};
	}
	const nextPolicy = { ...policy, intents: [...intents, candidate] };
	return { ok: true, policy: nextPolicy, reasons: [], changed: true, intent: candidate };
}

/**
 * 更新发布意图状态（unknown/published/failed）。必须已有该 tag 的发布意图；
 * 不允许凭空创建缺少 tag/plugin/carrier/build 的非法意图（fail-closed）。
 *
 * #220 S1-3「缺证一律阻断」：
 *   - `published` 必须提供**registry 实测** integrity（缺 → release-intent-integrity-missing）；
 *     若意图里已记录期望 integrity 且与实测不符 → artifact-identity-mismatch，**不得结算**；
 *   - `failed` 必须提供人工核销证据（见 validateManualEvidence）；有正证据（任一版本可见）
 *     时拒绝写 failed。证据只落摘要（sha256），不把原文写进 release-meta；
 *   - `unknown` 保持原语义（fail-closed，不需要证据）。
 *
 * @returns {{ok:boolean, policy:object|null, reasons:object[], changed:boolean}}
 */
export function markReleaseIntent(policy, { tag, status, note = "", integrity = null, pluginIntegrity = null, evidence = null, updatedAt = new Date().toISOString() } = {}) {
	const validation = validateBuildPolicy(policy);
	if (!validation.ok) return { ok: false, policy: null, reasons: validation.reasons, changed: false };
	if (!["unknown", "published", "failed"].includes(status)) {
		return { ok: false, policy: null, reasons: [reason("release-intent-status-invalid", String(status))], changed: false };
	}
	if (integrity !== null && integrity !== undefined && (typeof integrity !== "string" || !INTEGRITY_RE.test(integrity))) {
		return { ok: false, policy: null, reasons: [reason("release-intent-invalid", `非法 integrity: ${JSON.stringify(integrity)}`)], changed: false };
	}
	if (status === "published" && (integrity === null || integrity === undefined)) {
		return {
			ok: false,
			policy: null,
			reasons: [reason("release-intent-integrity-missing", "published 必须提供来自 registry 的实测 carrier integrity（不得凭可见性/退出码结算）")],
			changed: false,
		};
	}
	if (pluginIntegrity !== null && pluginIntegrity !== undefined && (typeof pluginIntegrity !== "string" || !INTEGRITY_RE.test(pluginIntegrity))) {
		return { ok: false, policy: null, reasons: [reason("release-intent-invalid", `非法 pluginIntegrity: ${JSON.stringify(pluginIntegrity)}`)], changed: false };
	}
	if (status === "published" && (pluginIntegrity === null || pluginIntegrity === undefined)) {
		return {
			ok: false,
			policy: null,
			reasons: [reason("plugin-identity-missing", "published 必须同时提供来自 registry 的实测 plugin integrity：只在 carrier 上核身份不能证明双制品完成")],
			changed: false,
		};
	}
	let evidenceResult = null;
	if (status === "failed") {
		evidenceResult = validateManualEvidence(evidence);
		if (!evidenceResult.ok) return { ok: false, policy: null, reasons: evidenceResult.reasons, changed: false };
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
	// 期望完整性 vs 实测完整性：不符一律不结算（含「已 published 后再用另一个 integrity 打一次」）。
	if (status === "published" && typeof current.integrity === "string" && current.integrity !== integrity) {
		return {
			ok: false,
			policy: null,
			reasons: [reason("artifact-identity-mismatch", `${tag} 意图记录的期望 integrity=${current.integrity} 与 registry 实测=${integrity} 不符：不得结算为 published，按 §10.3 人工核销`)],
			changed: false,
		};
	}
	if (status === "published" && typeof current.pluginIntegrity === "string" && current.pluginIntegrity !== pluginIntegrity) {
		return {
			ok: false,
			policy: null,
			reasons: [reason("artifact-identity-mismatch", `${tag} 意图记录的期望 pluginIntegrity=${current.pluginIntegrity} 与 registry 实测=${pluginIntegrity} 不符：不得结算为 published`)],
			changed: false,
		};
	}
	if (current.status === status) {
		return { ok: true, policy, reasons: [], changed: false };
	}
	if (current.status === "published" || current.status === "failed") {
		return {
			ok: false,
			policy: null,
			reasons: [reason("release-intent-conflict", `${tag} 已处于终态 ${current.status}`)],
			changed: false,
		};
	}
	const next = {
		...current,
		status,
		note: note || current.note,
		updatedAt,
		...(integrity !== null && integrity !== undefined ? { integrity } : {}),
		...(pluginIntegrity !== null && pluginIntegrity !== undefined ? { pluginIntegrity } : {}),
	};
	if (evidenceResult) {
		// 证据只落摘要 + 结构化字段，绝不落原始内容/日志/token。
		next.failedEvidence = {
			schema: evidenceResult.evidence.schema,
			kind: evidenceResult.evidence.kind,
			observedAt: evidenceResult.evidence.observedAt,
			operator: evidenceResult.evidence.operator,
			authority: evidenceResult.evidence.authority,
			registry: evidenceResult.evidence.registry,
			...(evidenceResult.evidence.runEvidence ? { runEvidence: evidenceResult.evidence.runEvidence } : {}),
			digest: evidenceResult.digest,
		};
	}
	intents[index] = next;
	const nextPolicy = { ...policy, intents };
	return { ok: true, policy: nextPolicy, reasons: [], changed: true };
}

/**
 * 记录一次「恢复出口」的消耗（#220 S1.5）。
 *
 * 一次性语义按**证据 bundle 摘要**判定：同一份证据不能被消费两次（第二次报
 * `recovery-already-consumed`）；新一次事故会带来新的 run/新 bundle，可以继续处理。
 * 记录只进 release-meta 的 intent.recovery.history（不含原始证据内容，只含
 * bundleDigest/runId/verdict/collectedAt/headSha/operator/consumedAt）。
 *
 * @param {object} policy
 * @param {{tag:string, action:"resume"|"abandon", evidence:object, allowTerminal?:boolean,
 *   nextStatus?:"submitted"|"unknown"|"published"|"failed", updatedAt?:string}} input
 * @returns {{ok:boolean, policy:object|null, reasons:object[], changed:boolean, recovery:object|null}}
 */
export function attachRecovery(policy, { tag, action, evidence, allowTerminal = false, nextStatus = null, updatedAt = new Date().toISOString() } = {}) {
	const validation = validateBuildPolicy(policy);
	if (!validation.ok) return { ok: false, policy: null, reasons: validation.reasons, changed: false, recovery: null };
	// #221 R05/R06：converge（只修落后指针/补结案）与 terminate（安全终止）同样是一次
	// 需要独立授权、一次性消费的恢复动作。
	if (!["resume", "abandon", "converge", "terminate"].includes(action)) {
		return { ok: false, policy: null, reasons: [reason("recovery-action-invalid", String(action))], changed: false, recovery: null };
	}
	const permit = evidence !== null && typeof evidence === "object" && !Array.isArray(evidence)
		? (typeof evidence.permit === "string" ? evidence.permit : evidence.bundleDigest)
		: null;
	if (typeof permit !== "string" || permit.length < 8 || permit.length > 200) {
		return { ok: false, policy: null, reasons: [reason("recovery-evidence-invalid", "缺少合法的 permit/bundleDigest")], changed: false, recovery: null };
	}
	const intents = (Array.isArray(policy.intents) ? policy.intents : []).map((intent) => ({ ...intent }));
	let index = -1;
	for (let cursor = intents.length - 1; cursor >= 0; cursor -= 1) {
		if (intents[cursor].tag === tag) { index = cursor; break; }
	}
	if (index === -1) return { ok: false, policy: null, reasons: [reason("release-intent-missing", String(tag))], changed: false, recovery: null };
	const current = intents[index];
	if (!isLedgerTracked(current)) {
		return { ok: false, policy: null, reasons: [reason("legacy-unproven", `${tag} 是账本前意图：禁止恢复动作`)], changed: false, recovery: null };
	}
	const terminal = current.status === "published" || current.status === "failed";
	if (terminal && !allowTerminal) {
		return { ok: false, policy: null, reasons: [reason("release-intent-conflict", `${tag} 已处于终态 ${current.status}`)], changed: false, recovery: null };
	}
	const history = Array.isArray(current.recovery?.history) ? current.recovery.history : [];
	if (history.some((entry) => entry?.permit === permit || (entry?.bundleDigest !== undefined && entry.bundleDigest === permit))) {
		return {
			ok: false,
			policy: null,
			reasons: [reason("recovery-already-consumed", `${tag} 的恢复许可 ${permit.slice(0, 24)}… 已被消费过（一次性）`)],
			changed: false,
			recovery: null,
		};
	}
	const entry = {
		action,
		permit,
		...(evidence.bundleDigest ? { bundleDigest: evidence.bundleDigest } : {}),
		carrierArm: evidence.carrierArm ?? null,
		runId: evidence.runId ?? null,
		verdict: evidence.verdict ?? null,
		collectedAt: evidence.collectedAt ?? null,
		headSha: evidence.headSha ?? null,
		operator: evidence.operator ?? null,
		evidenceSource: evidence.evidenceSource ?? null,
		// #221 R04/R05：恢复理由、维护者确认文本与 tag 对象 OID 一并留痕（不含原始证据）。
		...(typeof evidence.reason === "string" && evidence.reason !== "" ? { reason: evidence.reason } : {}),
		...(typeof evidence.confirm === "string" && evidence.confirm !== "" ? { confirm: evidence.confirm } : {}),
		...(typeof evidence.tagOid === "string" ? { tagOid: evidence.tagOid } : {}),
		consumedAt: updatedAt,
	};
	if (nextStatus !== null && !["submitted", "unknown", "published", "failed"].includes(nextStatus)) {
		return { ok: false, policy: null, reasons: [reason("recovery-status-invalid", String(nextStatus))], changed: false, recovery: null };
	}
	if (nextStatus !== null && current.status !== nextStatus && (current.status === "published" || current.status === "failed")) {
		return { ok: false, policy: null, reasons: [reason("release-intent-conflict", `${tag} 已处于终态 ${current.status}`)], changed: false, recovery: null };
	}
	intents[index] = {
		...current,
		...(nextStatus !== null ? { status: nextStatus, updatedAt } : {}),
		recovery: { history: [...history, entry] },
	};
	return { ok: true, policy: { ...policy, intents }, reasons: [], changed: true, recovery: entry };
}

// ── #220 S2-lite：arm / verified 写前账（唯一可信的「是否已派发」来源）──────────────
//
// 设计要点（来自 S1.5 复审，P1-1/P1-2/P1-3）：
//   - 证据不能来自 GitHub UI 元数据（真实 run 的 job 名、skipped 步骤时间、多 attempt 都不可靠）；
//     唯一可信来源是**我们自己的写路径**：每次 npm publish 之前先往权威 release-meta 的意图
//     追加一条 arm 记录并推送成功，才允许发布。于是「插件 arm 不存在」= 由我们自己保证的
//     「插件请求从未发出」。
//   - arm 记录 append-only、按 eventId 幂等；同一 kind 只允许一条**未 verified** 的 arm
//     （防止两个 attempt 各拿一次发布许可）。
//   - verified 记录只能由 registry 实测 SRI 与 arm.sri 相等时追加（发布完成的证据）。

const ARM_KINDS = Object.freeze(["carrier", "plugin"]);

/** #220 S2-lite 收口：新意图的账本标记。缺这个标记的意图 = legacy（无 arms 证据，一律不可释放）。 */
export const LEDGER_VERSION = 2;

/** 意图是否由 arm 账本创建（可判定「未派发」）。legacy 意图一律 false。 */
export function isLedgerTracked(intent) {
	// 账本标记是唯一判据：arms 可以不存在（= 从未 arm）。缺标记的旧意图才是 legacy。
	return intent?.ledger === LEDGER_VERSION;
}

/**
 * 释放型动作的 legacy 守卫（复审 P1-3）：没有账本标记的旧意图（例如 v3.4.1 的
 * `legacy-b514194 unknown/build81`）没有 arms，**不得**被当作「双端未发」清槽。
 * 只能走平台侧人工核销（另立放行门），代码层一律 fail-closed。
 */
export function assertLedgerTracked(intent) {
	if (isLedgerTracked(intent)) return { ok: true, reasons: [] };
	return {
		ok: false,
		reasons: [reason("legacy-unproven", `${intent?.tag ?? "<tag>"} 是账本前（legacy）意图：没有 arms 证据，禁止任何释放/恢复动作；按 §10.3 走平台侧人工核销`)],
	};
}

/**
 * 首次发布时封存的产物期望（#220 S2-lite 收口，复审 P1-1/P1-4）：
 * `record-intent` 从构建产物实算 carrier/plugin 的 SRI/sha256/bytes 并写入意图。
 * 恢复时 `verify-artifact` 对照**这份期望**（而不是「已存在的 arm」），因此顺序是
 * verify → arm → publish，不再自相矛盾。
 */
export function sealedExpectation(intent, kind) {
	const sealed = intent?.sealed;
	if (sealed === null || typeof sealed !== "object" || Array.isArray(sealed)) return null;
	const entry = sealed[kind];
	if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
	return typeof entry.sri === "string" ? entry : null;
}

function isHex(value, length) {
	return typeof value === "string" && new RegExp(`^[0-9a-f]{${length}}$`).test(value);
}

/** 意图上的 arm 列表（旧意图没有该字段 → 空数组）。 */
export function armsOf(intent, kind = null) {
	const arms = Array.isArray(intent?.arms) ? intent.arms : [];
	return kind === null ? arms : arms.filter((arm) => arm?.kind === kind);
}

/** 意图上最近的 arm（按数组顺序，append-only）。 */
export function latestArm(intent, kind) {
	const arms = armsOf(intent, kind);
	return arms.length === 0 ? null : arms[arms.length - 1];
}

/** 某个 kind 的 arm 状态：absent（从未 arm）/ armed（已 arm 未 verified）/ verified（已核销）。 */
export function armState(intent, kind) {
	const arm = latestArm(intent, kind);
	if (arm === null) return "absent";
	const verified = (Array.isArray(intent?.verified) ? intent.verified : [])
		.filter((entry) => entry?.kind === kind && entry?.sri === arm.sri);
	return verified.length > 0 ? "verified" : "armed";
}

/** 该 kind 是否还有未结算的 arm（在途写风险）。 */
export function hasUnsettledArm(intent, kind) {
	return armState(intent, kind) === "armed";
}

function validateArm(arm) {
	const reasons = [];
	if (arm === null || typeof arm !== "object" || Array.isArray(arm)) {
		return { ok: false, reasons: [reason("arm-invalid", "arm 必须是对象")] };
	}
	if (!ARM_KINDS.includes(arm.kind)) reasons.push(reason("arm-invalid", `kind=${JSON.stringify(arm.kind)}`));
	if (typeof arm.eventId !== "string" || !/^[A-Za-z0-9_.:-]{8,120}$/.test(arm.eventId)) reasons.push(reason("arm-invalid", `eventId=${JSON.stringify(arm.eventId)}`));
	if (arm.attemptId !== undefined && (typeof arm.attemptId !== "string" || !/^[A-Za-z0-9_.:-]{8,120}$/.test(arm.attemptId))) reasons.push(reason("arm-invalid", `attemptId=${JSON.stringify(arm.attemptId)}`));
	if (typeof arm.sri !== "string" || !INTEGRITY_RE.test(arm.sri)) reasons.push(reason("arm-invalid", `sri=${JSON.stringify(arm.sri)}`));
	if (!isHex(arm.sha256, 64)) reasons.push(reason("arm-invalid", `sha256=${JSON.stringify(arm.sha256)}`));
	if (!isPositiveInteger(arm.bytes)) reasons.push(reason("arm-invalid", `bytes=${JSON.stringify(arm.bytes)}`));
	if (typeof arm.armedAt !== "string" || !isRfc3339Utc(arm.armedAt)) reasons.push(reason("arm-invalid", `armedAt=${JSON.stringify(arm.armedAt)}`));
	if (!isPositiveInteger(arm.runId)) reasons.push(reason("arm-invalid", `runId=${JSON.stringify(arm.runId)}`));
	if (arm.runAttempt !== undefined && arm.runAttempt !== null && !isPositiveInteger(arm.runAttempt)) reasons.push(reason("arm-invalid", `runAttempt=${JSON.stringify(arm.runAttempt)}`));
	if (typeof arm.tag !== "string" || parseReleaseTag(arm.tag) === null) reasons.push(reason("arm-invalid", `tag=${JSON.stringify(arm.tag)}`));
	if (!isPositiveInteger(arm.build)) reasons.push(reason("arm-invalid", `build=${JSON.stringify(arm.build)}`));
	if (arm.toolsCommit !== undefined && arm.toolsCommit !== null && !/^[0-9a-f]{7,64}$/.test(String(arm.toolsCommit))) reasons.push(reason("arm-invalid", `toolsCommit=${JSON.stringify(arm.toolsCommit)}`));
	return { ok: reasons.length === 0, reasons };
}

function armPayloadKey(arm) {
	// 幂等比较忽略 armedAt（服务端采集时间，重试必然不同）；其余字段必须完全一致。
	const { armedAt: _ignored, ...rest } = arm ?? {};
	return canonicalArmJson(rest);
}

function canonicalArmJson(value) {
	if (Array.isArray(value)) return `[${value.map(canonicalArmJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalArmJson(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

/**
 * 追加一条 arm（append-only、按 eventId 幂等）。
 *
 * 幂等：同 eventId + 同内容 → `{ok:true, changed:false}`（push 重试安全）；
 * 同 eventId + 异内容 → `arm-event-conflict`；
 * 同 kind 已有未 verified 的 arm → `arm-already-open`（同一制品只允许一次发布许可）；
 * 同 kind 已有 verified 的 arm → `arm-kind-closed`（已发布，不得再 arm）。
 *
 * @returns {{ok:boolean, policy:object|null, reasons:object[], changed:boolean, arm:object|null}}
 */
export function appendArm(policy, { tag, arm } = {}) {
	const validation = validateBuildPolicy(policy);
	if (!validation.ok) return { ok: false, policy: null, reasons: validation.reasons, changed: false, arm: null };
	const armValidation = validateArm(arm);
	if (!armValidation.ok) return { ok: false, policy: null, reasons: armValidation.reasons, changed: false, arm: null };
	if (arm.tag !== tag) return { ok: false, policy: null, reasons: [reason("arm-tag-mismatch", `arm.tag=${arm.tag} 期望=${tag}`)], changed: false, arm: null };
	const intents = (Array.isArray(policy.intents) ? policy.intents : []).map((intent) => ({ ...intent }));
	let index = -1;
	for (let cursor = intents.length - 1; cursor >= 0; cursor -= 1) {
		if (intents[cursor].tag === tag) { index = cursor; break; }
	}
	if (index === -1) return { ok: false, policy: null, reasons: [reason("release-intent-missing", String(tag))], changed: false, arm: null };
	const current = intents[index];
	if (!isLedgerTracked(current)) {
		return { ok: false, policy: null, reasons: [reason("legacy-unproven", `${tag} 是账本前意图：不得补记 arm（无法证明首发原件）`)], changed: false, arm: null };
	}
	if (!OPEN_INTENT_STATUSES.includes(current.status)) {
		return { ok: false, policy: null, reasons: [reason("release-intent-conflict", `${tag} 已处于终态 ${current.status}，不得再 arm`)], changed: false, arm: null };
	}
	if (arm.build !== current.build || arm.tag !== current.tag) {
		return { ok: false, policy: null, reasons: [reason("arm-coordinate-mismatch", `arm.build=${arm.build} intent.build=${current.build}`)], changed: false, arm: null };
	}
	const sameEvent = armsOf(current).find((entry) => entry.eventId === arm.eventId);
	if (sameEvent) {
		if (armPayloadKey(sameEvent) === armPayloadKey(arm)) {
			return { ok: true, policy, reasons: [], changed: false, arm: sameEvent };
		}
		return { ok: false, policy: null, reasons: [reason("arm-event-conflict", `eventId=${arm.eventId} 已存在且内容不同（同 id 异数据拒绝）`)], changed: false, arm: null };
	}
	// 首发原件守卫：arm 必须与首次发布封存的双产物期望完全一致（重建字节在这里被拒）。
	const sealed = sealedExpectation(current, arm.kind);
	if (sealed === null) {
		return { ok: false, policy: null, reasons: [reason("sealed-expectation-missing", `${tag} 缺少 ${arm.kind} 的封存期望：无法证明这是首发原件`)], changed: false, arm: null };
	}
	if (arm.sri !== sealed.sri || arm.sha256 !== sealed.sha256 || arm.bytes !== sealed.bytes) {
		return {
			ok: false,
			policy: null,
			reasons: [reason("arm-sri-mismatch", `${arm.kind}: arm=${arm.sri}/${arm.sha256}/${arm.bytes} sealed=${sealed.sri}/${sealed.sha256}/${sealed.bytes}`)],
			changed: false,
			arm: null,
		};
	}
	const state = armState(current, arm.kind);
	if (state === "armed") {
		return { ok: false, policy: null, reasons: [reason("arm-already-open", `${tag} 的 ${arm.kind} 已有未核销 arm（可能有在途写），同一制品只允许一次发布许可`)], changed: false, arm: null };
	}
	if (state === "verified") {
		return { ok: false, policy: null, reasons: [reason("arm-kind-closed", `${tag} 的 ${arm.kind} 已 verified，不得再次 arm`)], changed: false, arm: null };
	}
	intents[index] = { ...current, arms: [...(Array.isArray(current.arms) ? current.arms : []), arm] };
	return { ok: true, policy: { ...policy, intents }, reasons: [], changed: true, arm };
}

/**
 * 追加 verified 记录：只接受与既有 arm.sri **相等**的 registry 实测 SRI。
 * 同 kind 同 sri 重复调用幂等；不同 sri → `arm-sri-mismatch`。
 */
export function appendVerified(policy, { tag, kind, sri, sha256 = null, runId = null, runAttempt = null, verifiedAt = new Date().toISOString() } = {}) {
	const validation = validateBuildPolicy(policy);
	if (!validation.ok) return { ok: false, policy: null, reasons: validation.reasons, changed: false };
	if (!ARM_KINDS.includes(kind)) return { ok: false, policy: null, reasons: [reason("verified-invalid", `kind=${JSON.stringify(kind)}`)], changed: false };
	if (typeof sri !== "string" || !INTEGRITY_RE.test(sri)) return { ok: false, policy: null, reasons: [reason("verified-invalid", `sri=${JSON.stringify(sri)}`)], changed: false };
	if (sha256 !== null && !isHex(sha256, 64)) return { ok: false, policy: null, reasons: [reason("verified-invalid", `sha256=${JSON.stringify(sha256)}`)], changed: false };
	if (!isRfc3339Utc(verifiedAt)) return { ok: false, policy: null, reasons: [reason("verified-invalid", `verifiedAt=${JSON.stringify(verifiedAt)}`)], changed: false };
	const intents = (Array.isArray(policy.intents) ? policy.intents : []).map((intent) => ({ ...intent }));
	let index = -1;
	for (let cursor = intents.length - 1; cursor >= 0; cursor -= 1) {
		if (intents[cursor].tag === tag) { index = cursor; break; }
	}
	if (index === -1) return { ok: false, policy: null, reasons: [reason("release-intent-missing", String(tag))], changed: false };
	const current = intents[index];
	if (!isLedgerTracked(current)) {
		return { ok: false, policy: null, reasons: [reason("legacy-unproven", `${tag} 是账本前意图：不得写 verified`)], changed: false };
	}
	const arm = latestArm(current, kind);
	if (arm === null) {
		return { ok: false, policy: null, reasons: [reason("arm-missing", `${tag} 没有 ${kind} 的 arm：不得凭空写 verified`)], changed: false };
	}
	if (arm.sri !== sri) {
		return { ok: false, policy: null, reasons: [reason("arm-sri-mismatch", `${kind}: registry=${sri} arm=${arm.sri}`)], changed: false };
	}
	const verified = Array.isArray(current.verified) ? current.verified : [];
	if (verified.some((entry) => entry?.kind === kind && entry?.sri === sri)) {
		return { ok: true, policy, reasons: [], changed: false };
	}
	const entry = {
		kind,
		sri,
		sha256: sha256 ?? arm.sha256,
		verifiedAt,
		runId: runId ?? arm.runId,
		runAttempt: runAttempt ?? arm.runAttempt ?? null,
	};
	intents[index] = { ...current, verified: [...verified, entry] };
	return { ok: true, policy: { ...policy, intents }, reasons: [], changed: true };
}

/**
 * 释放型动作（resume/abandon/failed）的共同前置：
 * 某一端 `absent`（由我们的写路径保证未发）或 `verified`（已发布且核销）；`armed`（在途）一律拒绝。
 */
export function assertKindSettled(intent, kind) {
	const state = armState(intent, kind);
	if (state === "armed") {
		return { ok: false, reasons: [reason("arm-unsettled", `${intent?.tag ?? "<tag>"} 的 ${kind} 有未核销 arm：可能存在在途写，只能只读复核或人工核销`)] };
	}
	return { ok: true, reasons: [] };
}

/**
 * 释放型终态（#220 S2-lite）：把 open 意图关闭为 failed，并留下 closedBy + recovery 审计。
 *
 * 前置由调用方（CLI）用 arm 账本 + registry/time 观察来保证；本函数只再校验
 * 「没有未结算 arm」（armed 表示可能有在途写，绝不允许释放）。
 *
 * @param {{tag:string, action:"abandon"|"fail", operator:string, at?:string,
 *   carrierArm?:object|null, note?:string}} input
 */
export function closeRelease(policy, { tag, action, operator, at = new Date().toISOString(), carrierArm = null, note = "" } = {}) {
	const validation = validateBuildPolicy(policy);
	if (!validation.ok) return { ok: false, policy: null, reasons: validation.reasons, changed: false };
	if (action !== "abandon" && action !== "fail") return { ok: false, policy: null, reasons: [reason("close-action-invalid", String(action))], changed: false };
	if (typeof operator !== "string" || operator.trim() === "" || operator.length > 120) {
		return { ok: false, policy: null, reasons: [reason("operator-required", "释放型动作必须记录 operator")], changed: false };
	}
	const intents = (Array.isArray(policy.intents) ? policy.intents : []).map((intent) => ({ ...intent }));
	let index = -1;
	for (let cursor = intents.length - 1; cursor >= 0; cursor -= 1) {
		if (intents[cursor].tag === tag) { index = cursor; break; }
	}
	if (index === -1) return { ok: false, policy: null, reasons: [reason("release-intent-missing", String(tag))], changed: false };
	const current = intents[index];
	if (!isLedgerTracked(current)) {
		return { ok: false, policy: null, reasons: [reason("legacy-unproven", `${tag} 是账本前意图：没有 arms 证据，不得释放`)], changed: false };
	}
	if (!OPEN_INTENT_STATUSES.includes(current.status)) {
		return { ok: false, policy: null, reasons: [reason("release-intent-conflict", `${tag} 已处于终态 ${current.status}`)], changed: false };
	}
	for (const kind of ARM_KINDS) {
		if (hasUnsettledArm(current, kind)) {
			return { ok: false, policy: null, reasons: [reason("arm-unsettled", `${tag} 的 ${kind} 有未核销 arm：可能有在途写，不得释放`)], changed: false };
		}
	}
	const now = at;
	const history = Array.isArray(current.recovery?.history) ? current.recovery.history : [];
	intents[index] = {
		...current,
		status: "failed",
		updatedAt: now,
		closedBy: { action, operator, at: now, note: note || null, carrierArm: carrierArm ?? null },
		recovery: { history: [...history, { action, permit: `closed:${action}:${current.tag}:${now}`, at: now, operator, carrierArm: carrierArm ?? null }] },
	};
	return { ok: true, policy: { ...policy, intents }, reasons: [], changed: true };
}

/** 是否有任何未关闭意图（CI 发布前置门禁用）。 */
export function hasOpenReleaseIntents(policy) {
	return openReleaseIntents(policy).length > 0;
}

/** 同一 tag 的最近一条意图（没有则 null）。用于判定「已可见但意图未关闭」。 */
export function latestReleaseIntent(policy, tag) {
	const intents = Array.isArray(policy?.intents) ? policy.intents : [];
	for (let index = intents.length - 1; index >= 0; index -= 1) {
		if (intents[index]?.tag === tag) return intents[index];
	}
	return null;
}

/**
 * 只读通道收敛判定（docs/10-release.md §10.3、设计 §5 的 R5）。
 *
 * 已发布旧 tag 重跑**不要求** channel 等于该旧候选（历史候选可以落后），但消费者通道
 * 不得落后于本次候选，且指针必须是合法插件版本；否则「只读成功」就是假的（双可见但
 * 通道没跟上）。只判本次发布自己的目标通道：alpha/rc 看自己的 channel，stable 看 latest。
 *
 * @param {{tagKind?:string, pluginVersion:string, channelTag?:string|null,
 *   channelCurrent?:string|null, latestCurrent?:string|null}} input
 * @returns {{ok:boolean, reasons:object[], verdict:"converged"|"behind"|"invalid"|"unset"|"not-applicable",
 *   channel:string|null, current:string|null, candidate:string}}
 */
export function channelConvergence({ tagKind, pluginVersion, channelTag = null, channelCurrent = null, latestCurrent = null } = {}) {
	const candidate = String(pluginVersion ?? "");
	const channel = tagKind === "stable"
		? "latest"
		: (channelTag ?? (tagKind === "alpha" || tagKind === "rc" ? tagKind : null));
	const base = { channel, current: null, candidate };
	if (channel === null) return { ok: true, reasons: [], verdict: "not-applicable", ...base };
	const raw = channel === "latest" ? latestCurrent : channelCurrent;
	const current = raw === null || raw === undefined ? "" : String(raw);
	if (current === "") {
		return {
			ok: false,
			reasons: [reason("channel-not-converged", `${channel} 未设置：无法证明通道已收敛到 ${candidate} 或更高`)],
			verdict: "unset",
			...base,
		};
	}
	if (!isPluginVersion(current)) {
		return {
			ok: false,
			reasons: [reason("channel-invalid", `${channel}=${JSON.stringify(current)} 不是合法插件版本`)],
			verdict: "invalid",
			channel,
			current,
			candidate,
		};
	}
	if (!isPluginVersion(candidate)) {
		return {
			ok: false,
			reasons: [reason("candidate-plugin-version-invalid", JSON.stringify(candidate))],
			verdict: "invalid",
			channel,
			current,
			candidate,
		};
	}
	if (compareSemver(current, candidate) < 0) {
		return {
			ok: false,
			reasons: [reason("channel-not-converged", `${channel}=${current} 落后于本次候选 ${candidate}`)],
			verdict: "behind",
			channel,
			current,
			candidate,
		};
	}
	return { ok: true, reasons: [], verdict: "converged", channel, current, candidate };
}
