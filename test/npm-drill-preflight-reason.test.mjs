// issue #223：**载体 tag 契约的本地门禁**（不依赖 Verdaccio、不启动 drill）。
//
// 背景：`v3.4.2-alpha.1` 的 CI 在发版演练 A18 失败：预检已按 #222 S1-6b 的 staging 契约
// 输出 `carrier-publish-tag-not-staging` + `carrier-publish-tag-latest`，但 drill 仍期待
// 已废弃的 `carrier-publish-tag-not-app`。drill 只在 CI tag 发布时跑，本地六项门禁不覆盖它，
// 所以这里用 drill 自己的 `makePreflightFixture({kind:"bad-metadata"})` + `runPublishCarrierCheck`
// 把「预检 reason ↔ drill 期望」的契约钉进 `node --test`。
//
// 只断言 reason 契约，不复制整套发布校验：夹具是合成产物（不是真实 APK/构建记录），
// 因此预检还会报其它 reason；这里只要求 **tag 相关 reason** 与真实预检一致。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CARRIER_TAG_LATEST_REASON,
	CARRIER_TAG_NOT_STAGING_REASON,
	makePreflightFixture,
	runPublishCarrierCheck,
} from "../tools/release/lib/npm-drill/projection.mjs";

const PLUGIN_NAME = "@marktrue/dsh-mobile-remote";
const PLUGIN_VERSION = "9.9.1";
const CARRIER_VERSION = `${PLUGIN_VERSION}-app`;
const APP_VERSION = `${PLUGIN_VERSION}+1`;
const APK_FILE = "DSH-Remote-v9.9.1.apk";
const PLUGIN_FILE = "marktrue-dsh-mobile-remote-9.9.1.tgz";
const PLUGIN_CONTENT_SHA256 = "b".repeat(64);

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
const writeJson = async (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

function run(command, args, cwd) {
	const result = spawnSync(command, args, { cwd, encoding: "utf8" });
	assert.equal(result.status, 0, `${command} ${args.join(" ")} 失败：${result.stderr || result.stdout}`);
}

/** 合成 drill 投影所需的 dist 资产（插件 tgz / APK / 主包 package.json）。 */
async function buildAssets(root) {
	const pluginPkgRoot = join(root, "plugin-pkg");
	const pluginPkgDir = join(pluginPkgRoot, "package");
	await mkdir(join(pluginPkgDir, "lib"), { recursive: true });
	await writeJson(join(pluginPkgDir, "package.json"), {
		name: PLUGIN_NAME,
		version: PLUGIN_VERSION,
		optionalDependencies: {
			[`${PLUGIN_NAME}-app`]: `npm:${PLUGIN_NAME}@${CARRIER_VERSION}`,
		},
	});
	await writeFile(join(pluginPkgDir, "lib", "index.js"), "export default 1;\n");
	const pluginTgz = join(root, PLUGIN_FILE);
	run("tar", ["-czf", pluginTgz, "-C", pluginPkgRoot, "package"]);

	const apkBuffer = Buffer.from("issue-223 preflight reason fixture (not a real APK)\n");
	const apk = join(root, APK_FILE);
	await writeFile(apk, apkBuffer);

	const mainPkgPath = join(root, "package.json");
	await writeJson(mainPkgPath, {
		name: PLUGIN_NAME,
		version: PLUGIN_VERSION,
		license: "MIT",
		description: "issue-223 preflight reason fixture",
		repository: { type: "git", url: "https://example.invalid/repo.git" },
		optionalDependencies: {
			[`${PLUGIN_NAME}-app`]: `npm:${PLUGIN_NAME}@${CARRIER_VERSION}`,
		},
	});

	return { root, pluginTgz, apk, apkBuffer, mainPkgPath };
}

/** 打一个只含 package/package.json 的载体 tarball（tag 由调用方指定）。 */
async function buildCarrierTarball(root, label, tag) {
	const pkgRoot = join(root, `carrier-${label}`);
	const pkgDir = join(pkgRoot, "package");
	await mkdir(pkgDir, { recursive: true });
	await writeJson(join(pkgDir, "package.json"), {
		name: PLUGIN_NAME,
		version: CARRIER_VERSION,
		private: false,
		description: "issue-223 preflight reason fixture carrier",
		license: "MIT",
		repository: { type: "git", url: "https://example.invalid/repo.git" },
		publishConfig: { access: "public", tag },
		files: [APK_FILE, "manifest.json", "README.md", "LICENSE"],
		appVersion: APP_VERSION,
		pluginContentSha256: PLUGIN_CONTENT_SHA256,
	});
	const tarball = join(root, `carrier-${label}.tgz`);
	run("tar", ["-czf", tarball, "-C", pkgRoot, "package"]);
	const info = await stat(tarball);
	return { tarball, size: info.size, sha256: sha256(await readFile(tarball)) };
}

/** 按 drill 的目录形状写一份预检夹具（manifest/app-carrier/主包/APK/插件 tgz/载体 tgz）。 */
async function writeFixture(assets, label, tag) {
	const dir = join(assets.root, `fixture-${label}`);
	await mkdir(dir, { recursive: true });
	const carrier = await buildCarrierTarball(assets.root, label, tag);
	const pluginInfo = await stat(assets.pluginTgz);
	const manifest = {
		app: { version: APP_VERSION, file: APK_FILE, size: assets.apkBuffer.length, sha256: sha256(assets.apkBuffer) },
		plugin: {
			version: PLUGIN_VERSION,
			file: PLUGIN_FILE,
			size: pluginInfo.size,
			sha256: sha256(await readFile(assets.pluginTgz)),
			contentSha256: PLUGIN_CONTENT_SHA256,
		},
	};
	const record = {
		file: `carrier-${label}.tgz`,
		size: carrier.size,
		sha256: carrier.sha256,
		version: CARRIER_VERSION,
		appVersion: APP_VERSION,
		pluginContentSha256: PLUGIN_CONTENT_SHA256,
	};
	await writeJson(join(dir, "manifest.json"), manifest);
	await writeJson(join(dir, "app-carrier.json"), record);
	await writeFile(join(dir, PLUGIN_FILE), await readFile(assets.pluginTgz));
	await writeFile(join(dir, APK_FILE), assets.apkBuffer);
	await writeFile(join(dir, `carrier-${label}.tgz`), await readFile(carrier.tarball));
	const mainPkgPath = join(dir, "package.json");
	await writeFile(mainPkgPath, await readFile(assets.mainPkgPath));
	return { dir, mainPkgPath };
}

const ENV = { ...process.env, npm_config_offline: "true", npm_config_audit: "false", npm_config_fund: "false" };

/** 跑预检并返回稳定 reason 列表。 */
async function preflightReasons({ root, dir, mainPkgPath }) {
	const result = await runPublishCarrierCheck({
		distDir: dir,
		mainPkgPath,
		env: ENV,
		logFile: join(root, "preflight.log"),
	});
	assert.equal(result.ok, false, `预检应拒绝坏 tag 夹具：${result.stdout ?? ""}`);
	return result.reasons;
}

test("#223 tag 契约常量与预检词表一致（staging/latest）", () => {
	assert.equal(CARRIER_TAG_NOT_STAGING_REASON, "carrier-publish-tag-not-staging");
	assert.equal(CARRIER_TAG_LATEST_REASON, "carrier-publish-tag-latest");
});

test("#223 makePreflightFixture(bad-metadata) + runPublishCarrierCheck：tag=latest 同时产出 staging 与 latest reason", async () => {
	const root = await mkdtemp(join(tmpdir(), "issue223-preflight-"));
	try {
		const assets = await buildAssets(root);
		const baseCarrier = await buildCarrierTarball(root, "base", "app-staging");
		const pluginInfo = await stat(assets.pluginTgz);
		const manifest = {
			app: { version: APP_VERSION, file: APK_FILE, size: assets.apkBuffer.length, sha256: sha256(assets.apkBuffer) },
			plugin: {
				version: PLUGIN_VERSION,
				file: PLUGIN_FILE,
				size: pluginInfo.size,
				sha256: sha256(await readFile(assets.pluginTgz)),
				contentSha256: PLUGIN_CONTENT_SHA256,
			},
		};
		const record = {
			file: "carrier-base.tgz",
			size: baseCarrier.size,
			sha256: baseCarrier.sha256,
			version: CARRIER_VERSION,
			appVersion: APP_VERSION,
			pluginContentSha256: PLUGIN_CONTENT_SHA256,
		};
		const fixture = await makePreflightFixture({
			assets: {
				manifest,
				record,
				pluginTgz: assets.pluginTgz,
				apk: assets.apk,
				carrierTgz: baseCarrier.tarball,
			},
			workDir: root,
			kind: "bad-metadata",
			mainPackage: JSON.parse(await readFile(assets.mainPkgPath, "utf8")),
			env: ENV,
			logFile: join(root, "fixture.log"),
		});
		assert.equal(fixture.ok, true, `夹具应构造成功：${fixture.error ?? ""}`);

		const reasons = await preflightReasons({ root, dir: fixture.dir, mainPkgPath: fixture.mainPkgPath });
		assert.ok(
			reasons.includes(CARRIER_TAG_NOT_STAGING_REASON),
			`tag=latest 必须命中 ${CARRIER_TAG_NOT_STAGING_REASON}；实际 reasons=${reasons.join(",")}`,
		);
		assert.ok(
			reasons.includes(CARRIER_TAG_LATEST_REASON),
			`tag=latest 必须命中 ${CARRIER_TAG_LATEST_REASON}；实际 reasons=${reasons.join(",")}`,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("#223 tag=app（显式消费者通道）只命中 not-staging，不命中 latest", async () => {
	const root = await mkdtemp(join(tmpdir(), "issue223-tag-app-"));
	try {
		const assets = await buildAssets(root);
		const fixture = await writeFixture(assets, "app", "app");
		const reasons = await preflightReasons({ root, ...fixture });
		assert.ok(
			reasons.includes(CARRIER_TAG_NOT_STAGING_REASON),
			`tag=app 必须命中 ${CARRIER_TAG_NOT_STAGING_REASON}；实际 reasons=${reasons.join(",")}`,
		);
		assert.ok(
			!reasons.includes(CARRIER_TAG_LATEST_REASON),
			`tag=app 不应命中 ${CARRIER_TAG_LATEST_REASON}；实际 reasons=${reasons.join(",")}`,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("#223 合法 app-staging：不因 tag 报错", async () => {
	const root = await mkdtemp(join(tmpdir(), "issue223-tag-staging-"));
	try {
		const assets = await buildAssets(root);
		const fixture = await writeFixture(assets, "staging", "app-staging");
		const result = await runPublishCarrierCheck({
			dir: fixture.dir,
			distDir: fixture.dir,
			mainPkgPath: fixture.mainPkgPath,
			env: ENV,
			logFile: join(root, "preflight.log"),
		});
		assert.ok(
			!result.reasons.includes(CARRIER_TAG_NOT_STAGING_REASON),
			`app-staging 不应命中 ${CARRIER_TAG_NOT_STAGING_REASON}；实际 reasons=${result.reasons.join(",")}`,
		);
		assert.ok(
			!result.reasons.includes(CARRIER_TAG_LATEST_REASON),
			`app-staging 不应命中 ${CARRIER_TAG_LATEST_REASON}；实际 reasons=${result.reasons.join(",")}`,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("#223 drill A18 引用共享 reason 常量（防止再次与预检词表脱节）", async () => {
	const phases = await readFile(new URL("../tools/release/lib/npm-drill/phases.mjs", import.meta.url), "utf8");
	assert.match(phases, /CARRIER_TAG_NOT_STAGING_REASON/, "A18 必须引用 CARRIER_TAG_NOT_STAGING_REASON");
	assert.match(phases, /CARRIER_TAG_LATEST_REASON/, "A18 必须引用 CARRIER_TAG_LATEST_REASON");
	assert.doesNotMatch(phases, /carrier-publish-tag-not-app/, "不得残留已废弃的 carrier-publish-tag-not-app");
});
