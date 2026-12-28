// 插件版本解析 helper（旧自更新判定已移除；仅保留两端配对/对齐所需的 parseVersion）。
export function parseVersion(value) {
	const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+(\d+))?$/
		.exec(typeof value === "string" ? value.trim() : "");
	if (!m) return null;
	const prerelease = m[4] === undefined ? [] : m[4].split(".");
	// SemVer §9：纯数字的 prerelease 标识符不得有前导零（`alpha.01` 非法，`alpha.1` 合法）。
	for (const identifier of prerelease) {
		if (/^\d+$/.test(identifier) && identifier.length > 1 && identifier.startsWith("0")) return null;
	}
	return {
		major: +m[1],
		minor: +m[2],
		patch: +m[3],
		version: `${+m[1]}.${+m[2]}.${+m[3]}`,
		prerelease,
		build: m[5] === undefined ? null : +m[5],
	};
}
