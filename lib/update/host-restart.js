// 宿主重启能力：仅用于 `/plugin-inventory/restart`（手机触发 DSH 重启）。
// 自更新已下线；这里只保留重启形态探测、重启计划与执行。
import { spawn } from "node:child_process";

export function restartPlan({ form, pid = null, profile = "web", dshCommand = "dsh", respawnCommand = "" } = {}) {
	switch (form) {
	case "web-systemd":
		return {
			mode: "supervised",
			steps: ["终止当前宿主进程", "由 systemd 的 Restart=always 用原参数拉起"],
			commands: pid ? [`kill -TERM ${pid}`] : ["systemctl --user restart dsh-web.service"],
		};
	case "web-foreground":
		{
			const respawn = respawnCommand !== "" ? respawnCommand : `${dshCommand} web --profile ${profile}`;
			return {
				mode: "respawn",
				steps: ["终止当前宿主进程", "由分离脚本用原命令行重新拉起 dsh web"],
				commands: pid ? [`kill -TERM ${pid}`, respawn] : [respawn],
			};
		}
	default:
		return {
			mode: "unsupported",
			steps: ["当前形态不支持自动重启（DSH Desktop / macOS 需要人工重启）"],
			commands: [],
		};
	}
}

/**
 * 识别本机可自动重启的形态。
 * **默认读真实 `process.env`**——生产调用漏传 env 会让前台 web 永远探测不到。
 */
export function detectRestartForm({ env = process.env, platform = process.platform, hasSystemdUnit = () => false, commandLine = null } = {}) {
	if (platform === "win32" || platform === "darwin") return "unsupported";
	if (hasSystemdUnit()) return "web-systemd";
	if (env?.DSH_PROFILE || env?.DSH_WEB_FOREGROUND === "1") return "web-foreground";
	if (Array.isArray(commandLine) && isDshWebCommandLine(commandLine)) return "web-foreground";
	return "unsupported";
}

/**
 * 判断命令行是否是前台 `dsh web` 调用。
 * 只认「结尾是 dsh 入口 + `web` 子命令」的形状（兼容 `node <path>/dsh web ...`）。
 */
export function isDshWebCommandLine(commandLine) {
	if (!Array.isArray(commandLine) || commandLine.length < 2) return false;
	const rest = commandLine.slice(1);
	const dshIndex = rest.findIndex((arg) => typeof arg === "string" && /(^|\/)dsh$/i.test(arg));
	if (dshIndex === -1) return false;
	return firstDshPositional(rest.slice(dshIndex + 1)) === "web";
}

/** dsh 顶层会吃掉一个取值的选项。 */
const DSH_VALUE_OPTIONS = new Set([
	"--profile",
	"--from-default-profile",
	"--patch",
]);

/** 取 dsh 参数里第一个位置参数，跳过选项及其取值。 */
export function firstDshPositional(args) {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (typeof arg !== "string" || arg === "") continue;
		if (arg.startsWith("-")) {
			if (arg.includes("=")) continue;
			if (DSH_VALUE_OPTIONS.has(arg)) i++;
			continue;
		}
		return arg;
	}
	return "";
}

/** 用本进程原命令行重建一条可执行的 respawn 命令。 */
export function respawnCommandOf(commandLine) {
	if (!isDshWebCommandLine(commandLine)) return "";
	const parts = commandLine.map((arg) => String(arg));
	if (parts.length > 0) parts[0] = process.execPath;
	return parts.map(shellQuote).join(" ");
}

/** 最小 shell 引用：只给含空白/特殊字符的参数加引号。 */
function shellQuote(value) {
	const text = String(value);
	if (text === "") return "''";
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
	return `'${text.replace(/'/g, `'\\''`)}'`;
}

export function buildRestartScript({ plan, pid = null, delayMs = 3000 } = {}) {
	const seconds = Math.max(0, Math.round(delayMs / 1000));
	if (plan?.mode === "supervised") {
		return pid ? `sleep ${seconds}; kill -TERM ${pid}` : "";
	}
	if (plan?.mode === "respawn") {
		const respawn = plan.commands?.[plan.commands.length - 1] ?? "";
		if (!respawn) return "";
		const kill = pid ? `kill -TERM ${pid}; sleep 2; ` : "";
		return `sleep ${seconds}; ${kill}nohup ${respawn} >/dev/null 2>&1 &`;
	}
	return "";
}

/** 执行重启：分离一个 shell 去跑脚本。 */
export function runRestart({ plan, pid = null, delayMs = 3000, spawnImpl = spawn, log = () => {} } = {}) {
	const script = buildRestartScript({ plan, pid, delayMs });
	if (script === "") return { ok: false, error: "restart-unsupported" };
	try {
		const child = spawnImpl("bash", ["-lc", script], { detached: true, stdio: "ignore" });
		child.unref?.();
		log(`mobile-remote: 已安排重启（${plan.mode}）：${script}`);
		return { ok: true, script, pid: child.pid ?? null };
	} catch (e) {
		return { ok: false, error: `restart-spawn-failed: ${e?.message ?? e}` };
	}
}
