// 端点登记表（ADR 0019「能力登记强制化」；评审 #32 note 1286 的 W2）。
//
// 三条判据里「能力能不能用」看的是**能力声明**；而声明要成立，前提是"新增端点时必须有人
// 登记它"。此前这件事只写在 CONTRIBUTING 的文字要求里，没有机制兜底——于是必然漏。
//
// 这里把登记变成**可被测试检出**的东西：
//   - 从 `lib/index.js` 抽取所有正向分派（`rest === "..."`、`new Set([...]).has(rest)`），
//     与登记表**双向**比对：漏登记、陈旧登记、**方法不符**都会失败；
//   - 抽取正则容忍引号与空白差异（`rest === '/x'`、`rest==="/x"` 同样会被抓到）；
//   - 每条登记项都必须显式写出 `capability`（能力键或 `null`）；写了键就必须真的在
//     bootstrap 的 capabilities 里声明过，否则失败。
//
// 已知边界（不假装更强）：`methods` 由源码按分派段落推导，是**契约快照**而非运行期保证；
// 端点自身仍靠 `requireGet`/`method` 检查在运行时兜底。

/** 抽取正向分派所用的源码文件（相对仓库根）。 */
export const ENDPOINT_DISPATCH_SOURCE = "lib/index.js";

/** 从源码抽取"正向分派"及其方法（按分派段落判定，不看固定窗口）。 */
export function extractEndpointDetails(source) {
	const lines = source.split("\n");
	const marks = [];
	lines.forEach((line, index) => {
		for (const m of line.matchAll(/rest\s*===\s*['"]([^'"]+)['"]/g)) marks.push({ index, path: m[1] });
		for (const group of line.matchAll(/new Set\(\[([^\]]+)\]\)\s*\.has\(rest\)/g)) {
			for (const m of group[1].matchAll(/['"]([^'"]+)['"]/g)) marks.push({ index, path: m[1] });
		}
	});
	marks.sort((a, b) => a.index - b.index);
	const markLines = [...new Set(marks.map((m) => m.index))].sort((a, b) => a - b);
	const out = new Map();
	for (const { index, path } of marks) {
		if (out.has(path)) continue;
		const next = markLines.find((l) => l > index);
		const segment = lines.slice(index, next ?? Math.min(lines.length, index + 400)).join("\n");
		// 路由**头部**（分派行 + 紧随其后的 2 行）才代表该端点的方法契约；块内更深处的
		// GET/HEAD 分支（如 /goal 内部图片/下载分支）不能把整个端点判成 GET/HEAD。
		const header = lines.slice(index, Math.min(lines.length, index + 3)).join("\n");
		let methods = "GET/POST";
		// issue #60 recheck-2（R02）：头部显式 `(method === "GET" || method === "HEAD")`
		// 必须抽成 GET/HEAD——HEAD 是真实分派语义，不能被默认成 GET/POST。
		const allowsHead = /method\s*===\s*['"]GET['"]\s*\|\|\s*method\s*===\s*['"]HEAD['"]/.test(header)
			// 只读端点也可写成「GET/HEAD 之外 405」；排除紧跟 POST 的三方法形态。
			|| /method\s*!==\s*['"]GET['"]\s*&&\s*method\s*!==\s*['"]HEAD['"](?!\s*&&\s*method\s*!==\s*['"]POST['"])/.test(header);
		const allowsPost = /method\s*===\s*['"]POST['"]/.test(segment) || /requirePost\(method,\s*res\)/.test(segment);
		// re-review P1-1：图端点用「GET/HEAD/POST 之外的都 405」显式三分派；
		// 只认这一种精确形态，避免把 GET/HEAD + 块内 POST（真实 GET/POST）误判成三方法。
		const explicitHeadPost = /method\s*!==\s*['"]GET['"]\s*&&\s*method\s*!==\s*['"]HEAD['"]\s*&&\s*method\s*!==\s*['"]POST['"]/.test(header);
		if (explicitHeadPost) methods = "GET/HEAD/POST";
		else if (allowsHead && !allowsPost) methods = "GET/HEAD";
		else if (/requireGet\(method,\s*res\)/.test(segment) || /method\s*!==\s*['"]GET['"]/.test(segment)) methods = "GET";
		else if (/method\s*!==\s*['"]POST['"]/.test(segment)) methods = "POST";
		out.set(path, methods);
	}
	return out;
}

/**
 * 抽取 **bootstrap 响应**里实际声明的能力键（G2）。
 * 只认 `/bootstrap` 处理器里的那个 `capabilities: {...}` 块——SSE hello 里也有
 * `capabilities`，按"源码里第一个"抽取会误判（那样负向变异根本测不出来）。
 */
export function extractDeclaredCapabilities(source) {
	const lines = source.split("\n");
	const bootstrapAt = lines.findIndex((l) => /rest\s*===\s*['"]\/bootstrap['"]/.test(l));
	const from = bootstrapAt >= 0 ? bootstrapAt : 0;
	const tail = lines.slice(from).join("\n");
	const m = /capabilities:\s*\{/.exec(tail);
	if (!m) return new Set();
	// 从 `{` 起做花括号配平，取出完整块
	const open = tail.indexOf("{", m.index);
	let depth = 0;
	let end = -1;
	for (let i = open; i < tail.length; i++) {
		if (tail[i] === "{") depth++;
		else if (tail[i] === "}") {
			depth--;
			if (depth === 0) {
				end = i;
				break;
			}
		}
	}
	if (end < 0) return new Set();
	const block = tail.slice(open + 1, end);
	return new Set([...block.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:/g)].map((x) => x[1]));
}

/** 未声明能力时的显式豁免理由（登记表要求二者必居其一）。 */
export const NO_CAPABILITY_NEEDED = "端点级能力由 App 按 404/缺字段降级；能力声明机制覆盖的是帧/字段级特性";

/**
 * 双向比对。返回 `missing`（源码有、表里没有）、`stale`（表里有、源码没有）、
 * `methodMismatch`（方法不符）与 `undeclaredCapabilities`（登记了未声明的能力键）。
 */
export function diffRegisteredEndpoints(source, registered = REGISTERED_ENDPOINTS) {
	const dispatched = extractEndpointDetails(source);
	const known = new Map(registered.map((e) => [e.path, e]));
	const declared = extractDeclaredCapabilities(source);
	const missing = [...dispatched.keys()].filter((p) => !known.has(p)).sort();
	const stale = [...known.keys()].filter((p) => !dispatched.has(p)).sort();
	const methodMismatch = [...dispatched.entries()]
		.filter(([p, methods]) => known.has(p) && known.get(p).methods && known.get(p).methods !== methods)
		.map(([p, methods]) => ({ path: p, registered: known.get(p).methods, source: methods }))
		.sort((a, b) => a.path.localeCompare(b.path));
	const undeclaredCapabilities = [...new Set(
		registered.map((e) => e.capability).filter((c) => typeof c === "string" && c !== "" && !declared.has(c)),
	)].sort();
	const missingCapabilityField = registered.filter((e) => !("capability" in e)).map((e) => e.path).sort();
	// 没关联能力键的必须给出**显式豁免理由**（G2：不允许"忘了写"和"确实不需要"长得一样）
	const missingExemption = registered
		.filter((e) => (e.capability === null || e.capability === undefined) && !(typeof e.why === "string" && e.why.trim() !== ""))
		.map((e) => e.path)
		.sort();
	return { missing, stale, methodMismatch, undeclaredCapabilities, missingCapabilityField, missingExemption, dispatched, declared };
}

/** 已登记的 `/m/api/*` 端点（`path` 是去掉 `/m/api` 前缀后的部分）。 */
export const REGISTERED_ENDPOINTS = Object.freeze([
	{ path: "/account-usage", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/actions", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/attachment", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/balance", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/bootstrap", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/catalog", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	// GitLab #263 A1：DSH 设置中心只读摘要（显式 token、限流、no-store、绝不透出密钥/ref/token/登录链接）。
	{ path: "/dsh-settings/account", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/dsh-settings/remote", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/dsh-settings/general", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/dsh-settings/plugin-cards", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/dsh-settings/agent-presets", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	// GitLab #264 A2：专用页面最小安全写入（模型列表编辑 + Agent 默认预设；模型/预设各一组 GET + POST prepare/mutate）。
	{ path: "/dsh-settings/dedicated/v1/models", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	// GitLab #270 C4b：模型目录离线候选（只读；仅可信 pi-ai catalog provider，无网络/无密钥/无配置写）。
	{ path: "/dsh-settings/dedicated/v1/models/catalog-candidates", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/dsh-settings/dedicated/v1/models/prepare", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/dsh-settings/dedicated/v1/models/mutate", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	// GitLab #267 C2b：模型 API Key 只写替换/清除（预检/带票提交同一 POST；显式 token、限流、no-store）。
	{ path: "/dsh-settings/dedicated/v1/models/credential", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/dsh-settings/dedicated/v1/agent-presets", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/dsh-settings/dedicated/v1/agent-presets/prepare", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/dsh-settings/dedicated/v1/agent-presets/mutate", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	// GitLab #265 C1：官方卡片安全字段逐项写（官方 trust policy 已登记标量叶）。
	{ path: "/dsh-settings/dedicated/v1/official-cards", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/dsh-settings/dedicated/v1/official-cards/prepare", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/dsh-settings/dedicated/v1/official-cards/mutate", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/changes/diff", methods: "GET", capability: "turnTail" },
	{ path: "/changes/summary", methods: "GET", capability: "turnTail" },
	{ path: "/commands", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/skills", methods: "GET/HEAD", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/defaults", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/dev/approval-test", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/diagnostics", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/directories", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/event-detail", methods: "GET", capability: "eventTimeline" },
	{ path: "/events", methods: "GET", capability: "eventTimeline" },
	{ path: "/feedback", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/files", methods: "GET/HEAD", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/files/upload", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	// GitLab #233：会话文件浏览·关联检出（只读增量协议；能力位为 `files.checkoutRoots`，
	// 由 App 按能力对象判定；根/路径坐标与旧路由完全隔离）。
	{ path: "/file-roots", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/session-directories", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/session-files", methods: "GET/HEAD", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/session-image", methods: "GET/HEAD", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/workspace-image", methods: "GET/HEAD", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/workspace-image/consent", methods: "POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/git/branches", methods: "GET/HEAD", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/git/tags", methods: "GET/HEAD", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/git/capabilities", methods: "GET/HEAD", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/git/commit", methods: "GET/HEAD", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/git/file-history", methods: "GET/HEAD", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/git/files", methods: "GET/HEAD", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/git/graph", methods: "GET/HEAD/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/git/preview", methods: "GET/HEAD", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/git/repository", methods: "GET/HEAD", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/git/worktree", methods: "GET/HEAD", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/goal", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	// issue #106 引入：DSH 设置只读查看器（固定白名单投影；老宿主 200 + supported:false）。
	{ path: "/host-settings", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	// #231 / #245 引入：宿主设置 v2 只读发现（端点自带 capabilities 握手；写能力恒 false）。
	{ path: "/host-settings/v2/capabilities", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/host-settings/v2/namespaces", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/host-settings/v2/describe", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	// #231 / #246 引入：T8 标量写入（预检票据 / 提交；POST only，显式 x-mobile-token + 403/409/422/503 契约）。
	{ path: "/host-settings/v2/prepare", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/host-settings/v2/mutate", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	// #231 / #248 T10：config secret / credential-ref 只写替换/清除（独立单槽预检/提交；POST only，显式 token + 秘密限流）。
	{ path: "/host-settings/v2/secret", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/host-settings/v2/credential", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	// #231 / #249 T11：修改记录查询（GET/HEAD only；显式 token、稳定游标、无清空/重放；独立于写能力）。
	{ path: "/host-settings/v2/audit", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/history", methods: "GET", capability: "eventTimeline" },
	{ path: "/jobs", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/jobs/kill", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/llm-providers", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/llm-providers/probe", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/messages", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/notifications", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/notifications/delete", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/notifications/read", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-inventory", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	// issue #153 引入：只读安装源投影（GET/HEAD；老宿主返回 200 + supported:false）。
	{ path: "/plugin-inventory/registries", methods: "GET/HEAD", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	// issue #143 引入；补齐登记避免端点登记门禁红（方法与源码 requireGet 一致）。
	{ path: "/team/tasks", methods: "GET", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-inventory/versions", methods: "GET", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	// issue #175 P2：任意 spec 的安装前预校验（只读；不写 profile、不安装）。
	{ path: "/plugin-inventory/inspect", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	// issue #175 P3：插件市场索引（GET 只读 / POST 写电脑端配置）+ 搜索（SSRF 边界在实现里）。
	{ path: "/plugin-inventory/market/indexes", methods: "GET/HEAD/POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-inventory/market/search", methods: "GET", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-inventory/install", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-inventory/update", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-inventory/uninstall", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-inventory/toggle", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-inventory/entry-toggle", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-inventory/restart", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-inventory/mutation", methods: "GET", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-inventory/op", methods: "GET", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-inventory/op/cancel", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-update/check", methods: "GET/POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-update/prepare", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-update/log", methods: "GET", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/plugin-update", methods: "POST", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/push-test", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/qr-config", methods: "GET", capability: null, auth: "local-privileged", why: NO_CAPABILITY_NEEDED },
	{ path: "/queue", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/respond", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/send", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/send-receipt", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/session-config", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/sessions", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/sessions/archive", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/sessions/fork", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/sessions/stop", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/sessions/touch", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/sessions/unarchive", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/subagents", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/subagents/interrupt", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/team", methods: "GET/POST", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/todos", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/turn-file", methods: "GET/HEAD", capability: "turnTail" },
	{ path: "/turn-outline", methods: "GET", capability: "turnOutline" },
	{ path: "/update/apk", methods: "GET", capability: null, auth: "anonymous", why: NO_CAPABILITY_NEEDED },
	{ path: "/update/manifest", methods: "GET", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/update/plugin", methods: "GET", capability: null, auth: "required", why: NO_CAPABILITY_NEEDED },
	{ path: "/usage", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	// GitLab #181：语音输入（catalog 只读 + prepare/cancel/transcribe 显式动作）。
	// `speech` 能力键已在 bootstrap 的 capabilities 块声明（门禁校验）。
	{ path: "/voice/catalog", methods: "GET", capability: "speech" },
	{ path: "/voice/prepare", methods: "POST", capability: "speech" },
	{ path: "/voice/prepare/cancel", methods: "POST", capability: "speech" },
	{ path: "/voice/transcribe", methods: "POST", capability: "speech" },
	// GitLab #190：系统识别失败诊断摘要（只写宿主日志；旧宿主不声明 voiceDiagnostics）。
	{ path: "/voice/diagnostics", methods: "POST", capability: "voiceDiagnostics" },
	{ path: "/context-stats", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
	{ path: "/workspaces", methods: "GET", capability: null, why: NO_CAPABILITY_NEEDED },
]);
