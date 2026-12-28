// #272：自更新模块移除后，保留的重启纯函数（形态探测/计划/脚本/执行）回归。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildRestartScript,
	detectRestartForm,
	isDshWebCommandLine,
	respawnCommandOf,
	restartPlan,
	runRestart,
} from "../lib/update/host-restart.js";

test("detectRestartForm：平台/systemd/环境/命令行证据", () => {
	assert.equal(detectRestartForm({ platform: "win32", env: {} }), "unsupported");
	assert.equal(detectRestartForm({ platform: "darwin", env: {} }), "unsupported");
	assert.equal(detectRestartForm({ platform: "linux", env: {}, hasSystemdUnit: () => true }), "web-systemd");
	assert.equal(detectRestartForm({ platform: "linux", env: { DSH_PROFILE: "web" } }), "web-foreground");
	assert.equal(detectRestartForm({ platform: "linux", env: { DSH_WEB_FOREGROUND: "1" } }), "web-foreground");
	assert.equal(
		detectRestartForm({ platform: "linux", env: {}, commandLine: ["node", "/opt/dsh/bin/dsh", "web", "--port", "3080"] }),
		"web-foreground",
	);
	// --profile web 的 web 是选项值，不是子命令，不能误判成前台 web。
	assert.equal(
		detectRestartForm({ platform: "linux", env: {}, commandLine: ["node", "/opt/dsh/bin/dsh", "--profile", "web"] }),
		"unsupported",
	);
	assert.equal(detectRestartForm({ platform: "linux", env: {}, commandLine: ["node", "/opt/dsh/bin/dsh"] }), "unsupported");
});

test("isDshWebCommandLine / respawnCommandOf：只认 dsh web 前台形态并复用原参数", () => {
	assert.equal(isDshWebCommandLine(["node", "/opt/dsh/bin/dsh", "web", "--port", "3080"]), true);
	assert.equal(isDshWebCommandLine(["node", "/opt/dsh/bin/dsh", "--profile", "web"]), false);
	assert.equal(isDshWebCommandLine(["node", "/opt/dsh/bin/dsh", "web"]), true);
	const cmd = respawnCommandOf(["node", "/opt/dsh/bin/dsh", "web", "--port", "3080"]);
	assert.ok(cmd.startsWith(process.execPath), "优先使用 process.execPath");
	assert.ok(cmd.includes("/opt/dsh/bin/dsh") && cmd.includes("web") && cmd.includes("--port 3080"));
	assert.equal(respawnCommandOf(["node", "/opt/dsh/bin/dsh", "--profile", "web"]), "");
});

test("buildRestartScript：systemd 只终止；前台 respawn 终止后拉起；unsupported 为空", () => {
	assert.equal(
		buildRestartScript({ plan: restartPlan({ form: "web-systemd", pid: 123 }), pid: 123, delayMs: 2000 }),
		"sleep 2; kill -TERM 123",
	);
	assert.equal(
		buildRestartScript({
			plan: restartPlan({ form: "web-foreground", pid: 123, respawnCommand: "node /opt/dsh web --port 3080" }),
			pid: 123,
			delayMs: 1000,
		}),
		"sleep 1; kill -TERM 123; sleep 2; nohup node /opt/dsh web --port 3080 >/dev/null 2>&1 &",
	);
	assert.equal(
		buildRestartScript({ plan: restartPlan({ form: "web-foreground", pid: 123, respawnCommand: "" }), pid: 123 }),
		"sleep 3; kill -TERM 123; sleep 2; nohup dsh web --profile web >/dev/null 2>&1 &",
		"未提供原命令行时回退 dsh web --profile web",
	);
	assert.equal(buildRestartScript({ plan: restartPlan({ form: "unsupported" }) }), "");
});

test("runRestart：默认探测 + 注入 spawn 执行脚本并 unref；不支持的形态拒绝", () => {
	const form = detectRestartForm({ platform: "linux", env: { DSH_PROFILE: "web" } });
	const plan = restartPlan({ form, pid: 42, respawnCommand: "node /opt/dsh web --port 3080" });
	let spawnArgs = null;
	let unrefed = false;
	const child = { pid: 9876, unref() { unrefed = true; } };
	const result = runRestart({
		plan,
		pid: 42,
		delayMs: 1000,
		spawnImpl: (command, args, options) => {
			spawnArgs = { command, args, options };
			return child;
		},
	});
	assert.equal(result.ok, true);
	assert.equal(result.pid, 9876);
	assert.equal(spawnArgs.command, "bash");
	assert.equal(spawnArgs.args[0], "-lc");
	assert.match(spawnArgs.args[1], /nohup node \/opt\/dsh web --port 3080/);
	assert.equal(spawnArgs.options.detached, true);
	assert.equal(unrefed, true);

	const unsupported = runRestart({ plan: restartPlan({ form: "unsupported" }) });
	assert.equal(unsupported.ok, false);
	assert.equal(unsupported.error, "restart-unsupported");

	const failed = runRestart({
		plan,
		pid: 42,
		spawnImpl: () => { throw new Error("no-bash"); },
	});
	assert.equal(failed.ok, false);
	assert.match(failed.error, /^restart-spawn-failed/);
});
