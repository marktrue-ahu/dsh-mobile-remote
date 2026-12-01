// GitLab #181：语音 4 端点的 HTTP 接线测试（S1）。
//
// 走真实 `apply()` 路由（假 ctx / 假 speechToText / 假 speechController），
// 覆盖：精确分派、全局鉴权门、方法、503 fail-closed、413 预检、body 解析、
// 错误码投影、以及「Key/原始错误不进响应与日志」。
// 不访问真实宿主、不开真实网络、不 prepare/不下载/不付费。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { apply } from '../lib/index.js';
import { canonicalWav } from './fixtures/voice-wav.mjs';

const WAV_B64 = canonicalWav(3200).toString('base64');

/** 条件注入桩：模拟 Cordis `ctx.inject(["speechToText"], cb)`。 */
function injectSpeech(services) {
	return (deps, callback) => {
		assert.deepEqual(deps, ['speechToText']);
		callback({
			get: (name) => (name === 'speechToText' ? services.speechToText : undefined),
			effect: (effect) => {
				effect();
				return () => {};
			},
		});
	};
}

const CONFIG = {
	path: '/m',
	authToken: '1234567890123456',
	cookieName: 'dsh_mobile_token',
	trustedHosts: [],
	sessionTtlMs: 60_000,
	rechargeUrl: 'https://example.test/top-up',
	maxConnections: 4,
	pushUrls: [],
	pushCooldownMs: 1,
	doneGraceMs: 1,
	pushContent: 'minimal',
	rateLimit: {},
	lanBridge: { enabled: false, port: 3080, host: '127.0.0.1' },
	approvalMode: 'both',
};

class FakeResponse extends EventEmitter {
	constructor() {
		super();
		this.statusCode = 0;
		this.headers = {};
		this.chunks = [];
		this.writableEnded = false;
		this.destroyed = false;
	}
	writeHead(statusCode, headers = {}) { this.statusCode = statusCode; this.headers = headers; }
	write(chunk) { this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return true; }
	end(chunk = "") {
		if (chunk !== "") this.write(chunk);
		this.writableEnded = true;
		this.emit("finish");
	}
	destroy() { this.destroyed = true; this.emit("close"); }
}

class FakeRequest extends EventEmitter {
	constructor(url, method = "GET", headers = {}) {
		super();
		this.url = url;
		this.method = method;
		this.headers = { host: "127.0.0.1", "x-mobile-token": CONFIG.authToken, ...headers };
		this.socket = { remoteAddress: "127.0.0.1" };
	}
}

/** 构造宿主语音服务夹具（provider view + controller + 调用记录）。 */
function speechFixture({ providers, maxAudioBytes, maxDurationSeconds, transcribe } = {}) {
	const rows = providers ?? [{
		id: 'sensevoice-local',
		name: 'SenseVoiceSmall (INT8)',
		location: 'host-local',
		languages: ['auto', 'zh', 'en'],
		preparation: { phase: 'ready' },
	}];
	const view = {
		providers: rows,
		selection: { providerId: rows[0].id, language: 'auto' },
		maxAudioBytes: maxAudioBytes ?? 4 * 1024 * 1024,
		maxDurationSeconds: maxDurationSeconds ?? 120,
	};
	const calls = { prepare: [], cancel: [], transcribe: [] };
	const controller = {
		catalog: () => view,
		prepare(providerId) {
			calls.prepare.push(providerId);
			const row = view.providers.find((p) => p.id === providerId);
			if (row) row.preparation = { phase: 'checking' };
		},
		async cancelPreparation(providerId) {
			calls.cancel.push(providerId);
			const row = view.providers.find((p) => p.id === providerId);
			if (row) row.preparation = { phase: 'cancelled' };
		},
		async transcribe(request, signal) {
			calls.transcribe.push({ request, signal });
			if (transcribe) return transcribe(request, signal);
			return { text: '上海今天天气怎么样？', audioSeconds: 0.2, inferenceSeconds: 0.1 };
		},
	};
	const speechToText = {
		snapshot: () => view,
		providers: new Map(rows.map((row) => [
			row.id,
			{ provider: row.location === 'cloud' ? {} : { preparation: { prepare() {} } } },
		])),
	};
	return { view, controller, speechToText, calls };
}

/** 启动插件并取 `/m/api` 处理器（与既有路由测试同一套假 ctx）。 */
function createHarness(services = {}, options = {}) {
	const routes = [];
	const provided = new Map(Object.entries(services));
	const logs = [];
	const ctx = {
		webServer: {
			host: "127.0.0.1",
			port: 43120,
			register(spec) { routes.push(spec); return () => {}; },
		},
		logger: { warn: (message) => logs.push(String(message)), info() {}, debug() {} },
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on() { return () => {}; },
		effect(callback) {
			const disposer = callback?.();
			return typeof disposer === "function" ? disposer : () => {};
		},
		inject: options.inject ?? (() => {}),
		waterfall: async () => "unavailable",
	};
	const dispose = apply(ctx, CONFIG);
	return {
		route: routes.find((route) => route.path === "/m/api").handler,
		logs,
		clean() { dispose?.(); },
	};
}

async function call(route, { url, method = "GET", headers = {}, body } = {}) {
	const req = new FakeRequest(url, method, headers);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	if (body !== undefined) {
		const payload = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
		if (!("content-length" in req.headers)) req.headers["content-length"] = String(payload.length);
		setImmediate(() => {
			if (res.writableEnded) return;
			req.emit("data", payload);
			req.emit("end");
		});
	}
	await finished;
	const text = Buffer.concat(res.chunks).toString("utf8");
	let parsed;
	try { parsed = JSON.parse(text); } catch { parsed = text; }
	return { status: res.statusCode, body: parsed };
}

test('语音 4 端点：GET catalog / POST prepare / POST prepare-cancel / POST transcribe 全部可达', async () => {
	const fixture = speechFixture();
	const h = createHarness({ speechToText: fixture.speechToText, speechController: fixture.controller });
	try {
		const catalog = await call(h.route, { url: "/m/api/voice/catalog" });
		assert.equal(catalog.status, 200);
		assert.equal(catalog.body.ok, true);
		assert.equal(catalog.body.supported, true);
		assert.equal(catalog.body.providers[0].id, 'sensevoice-local');

		const prepare = await call(h.route, { url: "/m/api/voice/prepare", method: "POST", body: { providerId: 'sensevoice-local' } });
		assert.equal(prepare.status, 200);
		assert.equal(prepare.body.ok, true);
		assert.equal(prepare.body.provider.preparation, 'checking');

		// prepare 后模拟宿主准备完成，再验证转写链路（未 ready 会被 409 拦下）。
		fixture.view.providers[0].preparation = { phase: 'ready' };
		const transcribe = await call(h.route, {
			url: "/m/api/voice/transcribe",
			method: "POST",
			body: { providerId: 'sensevoice-local', audioBase64: WAV_B64 },
		});
		assert.equal(transcribe.status, 200);
		assert.deepEqual(transcribe.body, { ok: true, text: '上海今天天气怎么样？', audioSeconds: 0.2, inferenceSeconds: 0.1 });
		assert.equal(fixture.calls.transcribe.length, 1);
		assert.equal(fixture.calls.transcribe[0].request.providerId, 'sensevoice-local');
		assert.equal(fixture.calls.transcribe[0].request.audioBase64, WAV_B64);
		assert.equal(typeof fixture.calls.transcribe[0].signal?.aborted, 'boolean');

		const cancel = await call(h.route, { url: "/m/api/voice/prepare/cancel", method: "POST", body: { providerId: 'sensevoice-local' } });
		assert.equal(cancel.status, 200);
		assert.equal(cancel.body.ok, true);
		assert.equal(cancel.body.provider.preparation, 'cancelled');
	} finally { h.clean(); }
});

test('缺语音服务：catalog/prepare/transcribe 全部 503 speech-service-missing（fail-closed）', async () => {
	const h = createHarness({});
	try {
		for (const [url, method, body] of [
			['/m/api/voice/catalog', 'GET', undefined],
			['/m/api/voice/prepare', 'POST', { providerId: 'sensevoice-local' }],
			['/m/api/voice/prepare/cancel', 'POST', { providerId: 'sensevoice-local' }],
			['/m/api/voice/transcribe', 'POST', { providerId: 'sensevoice-local', audioBase64: WAV_B64 }],
		]) {
			const res = await call(h.route, { url, method, body });
			assert.equal(res.status, 503, url);
			assert.equal(res.body.error, 'speech-service-missing', url);
			assert.equal('text' in res.body, false);
		}
	} finally { h.clean(); }
});

test('全部走全局鉴权门：无口令 → 401 auth-required（不执行任何语音动作）', async () => {
	const fixture = speechFixture();
	const h = createHarness({ speechToText: fixture.speechToText, speechController: fixture.controller });
	try {
		const headers = { 'x-mobile-token': '' };
		for (const [url, method, body] of [
			['/m/api/voice/catalog', 'GET', undefined],
			['/m/api/voice/prepare', 'POST', { providerId: 'sensevoice-local' }],
			['/m/api/voice/transcribe', 'POST', { providerId: 'sensevoice-local', audioBase64: WAV_B64 }],
		]) {
			const res = await call(h.route, { url, method, headers, body });
			assert.equal(res.status, 401, url);
			assert.equal(res.body.error, 'auth-required', url);
		}
		assert.deepEqual(fixture.calls.transcribe, [], '未鉴权不得触发转写');
		assert.deepEqual(fixture.calls.prepare, [], '未鉴权不得触发准备');
	} finally { h.clean(); }
});

test('方法不匹配 → 405：POST catalog / GET transcribe', async () => {
	const fixture = speechFixture();
	const h = createHarness({ speechToText: fixture.speechToText, speechController: fixture.controller });
	try {
		const catalog = await call(h.route, { url: "/m/api/voice/catalog", method: "POST" });
		assert.equal(catalog.status, 405);
		const transcribe = await call(h.route, { url: "/m/api/voice/transcribe?x=1", method: "GET" });
		assert.equal(transcribe.status, 405);
		assert.equal(fixture.calls.transcribe.length, 0);
	} finally { h.clean(); }
});

test('transcribe：content-length 超体限 → 413 audio-too-large（不读 body、不调 provider）', async () => {
	const fixture = speechFixture();
	const h = createHarness({ speechToText: fixture.speechToText, speechController: fixture.controller });
	try {
		const res = await call(h.route, {
			url: "/m/api/voice/transcribe",
			method: "POST",
			headers: { "content-length": String(9 * 1024 * 1024) },
		});
		assert.equal(res.status, 413);
		assert.equal(res.body.error, 'audio-too-large');
		assert.equal(fixture.calls.transcribe.length, 0);
	} finally { h.clean(); }
});

test('transcribe：未知 provider → 400 unknown-provider；非规范音频 → 400 invalid-audio', async () => {
	const fixture = speechFixture();
	const h = createHarness({ speechToText: fixture.speechToText, speechController: fixture.controller });
	try {
		const unknown = await call(h.route, {
			url: "/m/api/voice/transcribe",
			method: "POST",
			body: { providerId: 'default', audioBase64: WAV_B64 },
		});
		assert.equal(unknown.status, 400);
		assert.equal(unknown.body.error, 'unknown-provider');

		const invalid = await call(h.route, {
			url: "/m/api/voice/transcribe",
			method: "POST",
			body: { providerId: 'sensevoice-local', audioBase64: '!!!!' },
		});
		assert.equal(invalid.status, 400);
		assert.equal(invalid.body.error, 'invalid-audio');
		assert.equal(fixture.calls.transcribe.length, 0);
	} finally { h.clean(); }
});

test('transcribe：provider 抛原始错误 → 502 transcription-failed，Key/路径不进响应与日志', async () => {
	const fixture = speechFixture({
		transcribe: async () => { throw new Error('sk-LEAK /home/mark/secret token=abc'); },
	});
	const h = createHarness({ speechToText: fixture.speechToText, speechController: fixture.controller });
	try {
		const res = await call(h.route, {
			url: "/m/api/voice/transcribe",
			method: "POST",
			body: { providerId: 'sensevoice-local', audioBase64: WAV_B64 },
		});
		assert.equal(res.status, 502);
		assert.equal(res.body.error, 'transcription-failed');
		assert.equal('detail' in res.body, false, '契约：detail 只能是固定短常量，默认省略');
		const wire = JSON.stringify(res.body);
		for (const leak of ['sk-LEAK', '/home/mark/secret', 'token=abc', WAV_B64.slice(0, 40)]) {
			assert.ok(!wire.includes(leak), `响应泄露了 ${leak}`);
		}
		const logs = h.logs.join('\n');
		for (const leak of ['sk-LEAK', '/home/mark/secret', 'token=abc', WAV_B64.slice(0, 40)]) {
			assert.ok(!logs.includes(leak), `日志泄露了 ${leak}`);
		}
	} finally { h.clean(); }
});

test('prepare：未知 provider 400；云端 provider-not-preparable 400（不触发下载）', async () => {
	const fixture = speechFixture({
		providers: [
			{ id: 'sensevoice-local', name: 'SenseVoice', location: 'host-local', languages: ['auto'], preparation: { phase: 'ready' } },
			{ id: 'deepseek-cloud', name: 'DeepSeek ASR (cloud)', location: 'cloud', languages: ['auto'], preparation: { phase: 'ready' } },
		],
	});
	const h = createHarness({ speechToText: fixture.speechToText, speechController: fixture.controller });
	try {
		const unknown = await call(h.route, { url: "/m/api/voice/prepare", method: "POST", body: { providerId: 'nope' } });
		assert.equal(unknown.status, 400);
		assert.equal(unknown.body.error, 'unknown-provider');

		const cloud = await call(h.route, { url: "/m/api/voice/prepare", method: "POST", body: { providerId: 'deepseek-cloud' } });
		assert.equal(cloud.status, 400);
		assert.equal(cloud.body.error, 'provider-not-preparable');
		assert.deepEqual(fixture.calls.prepare, [], '不可准备的 provider 不得调用 prepare（不下载）');

		const missingBody = await call(h.route, { url: "/m/api/voice/prepare", method: "POST", body: {} });
		assert.equal(missingBody.status, 400);
		assert.equal(missingBody.body.error, 'unknown-provider');
	} finally { h.clean(); }
});

test('catalog：云端 configured 只投影布尔，凭据 Key 不出现在响应', async () => {
	const fixture = speechFixture({
		providers: [
			{ id: 'sensevoice-local', name: 'SenseVoice', location: 'host-local', languages: ['auto'], preparation: { phase: 'ready' } },
			{ id: 'deepseek-cloud', name: 'DeepSeek ASR (cloud)', location: 'cloud', languages: ['auto'], preparation: { phase: 'ready' } },
		],
	});
	let resolved = 0;
	const credentials = { resolve: async () => { resolved += 1; return { value: 'sk-LEAK' }; } };
	const h = createHarness({ speechToText: fixture.speechToText, speechController: fixture.controller, credentials });
	try {
		const res = await call(h.route, { url: "/m/api/voice/catalog" });
		assert.equal(res.status, 200);
		const cloud = res.body.providers.find((p) => p.id === 'deepseek-cloud');
		assert.equal(cloud.configured, true);
		assert.equal(res.body.providers.find((p) => p.id === 'sensevoice-local').configured, true);
		assert.ok(resolved >= 1);
		assert.ok(!JSON.stringify(res.body).includes('sk-LEAK'), 'Key 不得进入 catalog 响应');
	} finally { h.clean(); }
});

test('云端 provider：只在宿主有 speechToText 时可选注入注册（无 speechToText 时不注册、不报错）', async () => {
	const registered = [];
	const speechToText = {
		register(provider) {
			registered.push(provider);
			return async () => {};
		},
	};
	const services = { speechToText, speechController: speechFixture().controller };
	const h = createHarness(services, { inject: injectSpeech(services) });
	try {
		assert.equal(registered.length, 1, '宿主有 speechToText 时必须注册 deepseek-cloud');
		assert.equal(registered[0].info.id, 'deepseek-cloud');
		assert.equal(registered[0].info.location, 'cloud');
	} finally { h.clean(); }

	const missing = createHarness({}, {
		inject: injectSpeech({ speechToText: undefined }),
	});
	try {
		assert.ok(missing.route, '没有 speechToText 时插件仍必须启动（可选依赖）');
	} finally { missing.clean(); }
});
