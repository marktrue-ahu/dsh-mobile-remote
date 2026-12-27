// 模拟旧宿主（如 0.1.0-rc.8）的 @deepseek-ai/dsh-credentials：存在 credentialRef 等旧导出，但没有 0.2.2-rc.3 才加入的 normalizeApiKey。
// 仅用于 host-compat 加载测试：从真实已安装模块源码中移除该导出，验证插件不再静态依赖它。
export async function resolve(specifier, context, nextResolve) {
	const resolved = await nextResolve(specifier, context);
	if (specifier === "@deepseek-ai/dsh-credentials") {
		return { ...resolved, url: `${resolved.url}${resolved.url.includes("?") ? "&" : "?"}old-host-no-normalize-api-key` };
	}
	return resolved;
}

export async function load(url, context, nextLoad) {
	if (url.includes("@deepseek-ai/dsh-credentials") && url.includes("old-host-no-normalize-api-key")) {
		const realUrl = url.replace(/[?&]old-host-no-normalize-api-key/, "");
		const loaded = await nextLoad(realUrl, context);
		let source = typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source).toString("utf8");
		source = source.replace(/\bnormalizeApiKey\s*,\s*/g, "");
		return { ...loaded, source };
	}
	return nextLoad(url, context);
}
