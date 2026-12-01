// GitLab #181：宿主侧语音能力投影 + 转写请求的规范校验（纯函数，可隔离测试）。
//
// 设计约束（issue #181 评论 4237 + DSH speechToText 契约）：
// - fail-closed：宿主没有 speechToText / speechController 时只报 supported:false，
//   不猜测、不按版本号推断、不宣称已启用。
// - 只读投影：仅暴露 id/name/location/languages/准备阶段；凭据、密钥、路径、URL 查询、
//   base64 音频等一律递归剥离，绝不进入响应或日志。
// - 不下载模型、不 prepare、不写 profile：本模块只读 snapshot，不触发任何副作用。
// - 转写请求校验：规范 base64 + 16kHz 单声道 PCM16 WAV（对齐 DSH validateWave），
//   显式 provider、无回退；校验通过前的任何数据都不会被送去识别。
// - 不自动发送、不写会话事件/附件：本模块只产出文字投影，提交仍由用户显式完成。

/** 默认录音限制（与 DSH speechController.Config 一致；宿主投影到时以投影为准）。 */
export const DEFAULT_VOICE_LIMITS = Object.freeze({
	maxAudioBytes: 4 * 1024 * 1024,
	maxDurationSeconds: 120,
});

/** 稳定原因码：UI 据此提示，绝不带路径/凭据/底层错误。 */
export const VOICE_REASONS = Object.freeze({
	OK: 'ok',
	SERVICE_MISSING: 'speech-service-missing',
	SNAPSHOT_UNAVAILABLE: 'snapshot-unavailable',
	PROJECTION_FAILED: 'projection-failed',
	INVALID_AUDIO: 'invalid-audio',
	AUDIO_TOO_LARGE: 'audio-too-large',
	AUDIO_TOO_LONG: 'audio-too-long',
	UNKNOWN_PROVIDER: 'unknown-provider',
	TRANSCRIPTION_FAILED: 'transcription-failed',
});

/**
 * 自由字符串过滤：provider 的 id/name/preparation/language 由宿主插件提供，
 * 不能盲信。任何含凭据/路径/URL/查询/base64 等敏感形态的值一律改为安全占位符，
 * 防止 DSH 侧插件异常或被篡改时把 token/路径带进 App 投影/日志。
 */
const SENSITIVE_VALUE = /(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|(?:\/|\\)[\w.~-]+\/|sk-[A-Za-z0-9]|bearer\s|token|secret|password|credential|api[_-]?key|authorization|cookie|[?&]\w+=|@|=|%[0-9a-f]{2}|[A-Za-z0-9+/]{40,}={0,2})/i;

/** 清洗自由字符串：仅放行短、无敏感形态的可打印文本；否则丢弃。 */
function safeLabel(value, fallback = '') {
	if (typeof value !== 'string') return fallback;
	const s = value.trim();
	if (s.length === 0 || s.length > 64 || SENSITIVE_VALUE.test(s)) return fallback;
	// 控制字符（含换行/制表）会被用于日志注入，直接拒绝。
	// eslint-disable-next-line no-control-regex
	if (/[\x00-\x1f\x7f]/.test(s)) return fallback;
	return s;
}

/** 枚举白名单：只允许以下准备阶段/步骤值，其余归为 unknown。 */
const PREPARATION_PHASES = new Set([
	'unprepared', 'ready', 'standby', 'cancelled', 'downloading', 'checking',
	'loading', 'waking', 'cancelling', 'failed',
]);
const PREPARATION_STEPS = new Set(['check', 'model', 'vad', 'verify', 'load']);

/** 单个 provider 的白名单投影；未知字段一律丢弃，自由字符串经过安全过滤。 */
function projectProvider(p) {
	if (!p || typeof p !== 'object') return null;
	// id 是路由键：只允许安全标签，非法值整条丢弃，避免把 token 当 provider id 投影。
	const id = safeLabel(p.id);
	if (!id) return null;
	const location = p.location === 'host-local' || p.location === 'cloud'
		? p.location : 'unknown';
	const languages = Array.isArray(p.languages)
		? p.languages
			.filter((x) => typeof x === 'string' && x.length > 0 && x.length <= 32 && !SENSITIVE_VALUE.test(x))
			.slice(0, 32)
		: [];
	// 准备状态只取枚举 phase/step，绝不透传原始字符串/URL/源/底层错误。
	let preparation = '';
	if (p.preparation && typeof p.preparation === 'object') {
		const phase = typeof p.preparation.phase === 'string' ? p.preparation.phase : '';
		const step = typeof p.preparation.step === 'string' ? p.preparation.step : '';
		preparation = (PREPARATION_PHASES.has(phase) ? phase : 'unknown')
			+ (PREPARATION_STEPS.has(step) ? `:${step}` : '');
	}
	return {
		id,
		name: safeLabel(p.name, id),
		location,
		languages,
		preparation,
	};
}

/**
 * 读取宿主 speechToText 快照，产出 fail-closed 的安全投影。
 *
 * @param {object} deps
 * @param {() => any} deps.getService 读取 ctx 服务的函数（缺服务时应返回 undefined）。
 * @param {object} [deps.limits] 录音限制投影；缺省用 DEFAULT_VOICE_LIMITS。
 * @returns {{supported:boolean, reason:string, maxAudioBytes:number,
 *            maxDurationSeconds:number, providers:Array}}
 */
export function buildVoiceCapabilities(deps) {
	const limits = normalizeLimits(deps?.limits);
	const base = {
		supported: false,
		reason: VOICE_REASONS.SERVICE_MISSING,
		maxAudioBytes: limits.maxAudioBytes,
		maxDurationSeconds: limits.maxDurationSeconds,
		providers: [],
	};
	let service;
	try {
		service = deps?.getService?.();
	} catch {
		return { ...base, reason: VOICE_REASONS.PROJECTION_FAILED };
	}
	if (!service || typeof service.snapshot !== 'function') return base;

	let snapshot;
	try {
		snapshot = service.snapshot();
	} catch {
		return { ...base, reason: VOICE_REASONS.SNAPSHOT_UNAVAILABLE };
	}
	if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.providers)) {
		return { ...base, reason: VOICE_REASONS.SNAPSHOT_UNAVAILABLE };
	}

	const providers = snapshot.providers
		.map(projectProvider)
		.filter((p) => p !== null);
	// 即便投影成功，若没有任何可用 provider 也不宣称 supported，避免 UI 误报已启用。
	if (providers.length === 0) {
		return { ...base, reason: VOICE_REASONS.SNAPSHOT_UNAVAILABLE };
	}
	return {
		...base,
		supported: true,
		reason: VOICE_REASONS.OK,
		providers,
	};
}

function normalizeLimits(limits) {
	const bytes = Number(limits?.maxAudioBytes);
	const seconds = Number(limits?.maxDurationSeconds);
	return {
		maxAudioBytes: Number.isFinite(bytes) && bytes > 46
			? Math.floor(bytes) : DEFAULT_VOICE_LIMITS.maxAudioBytes,
		maxDurationSeconds: Number.isFinite(seconds) && seconds > 0
			? Math.floor(seconds) : DEFAULT_VOICE_LIMITS.maxDurationSeconds,
	};
}

/** 严格校验规范 base64（拒绝非 canonical 编码，避免把垃圾数据送去 provider）。 */
function decodeCanonicalBase64(encoded, maxBytes) {
	if (typeof encoded !== 'string' || encoded.length === 0) return null;
	// base64 长度必须是 4 的倍数；只允许标准字母表 + 末尾最多两个 '='。
	if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null;
	// 上限先按编码长度粗筛，避免解码超大 payload。
	if (encoded.length > Math.ceil(maxBytes / 3) * 4) return null;
	let audio;
	try {
		audio = Buffer.from(encoded, 'base64');
	} catch {
		return null;
	}
	if (audio.toString('base64') !== encoded) return null; // 非 canonical（尾部填充位非零）
	if (audio.length > maxBytes) return null;
	return audio;
}

/**
 * 校验 WAV 头，返回音频时长（秒）；与 DSH `validateWave` 同一套规则。
 * 16kHz / 单声道 / PCM16 / 16bit / 32000 byteRate / 长度一致 / 偶数样本字节。
 */
export function validateCanonicalWave(audio, maxDurationSeconds) {
	if (!Buffer.isBuffer(audio)) throw new Error(VOICE_REASONS.INVALID_AUDIO);
	const ok = audio.length >= 46
		&& audio.toString('ascii', 0, 4) === 'RIFF'
		&& audio.toString('ascii', 8, 12) === 'WAVE'
		&& audio.toString('ascii', 12, 16) === 'fmt '
		&& audio.readUInt32LE(16) === 16
		&& audio.readUInt16LE(20) === 1
		&& audio.readUInt16LE(22) === 1
		&& audio.readUInt32LE(24) === 16000
		&& audio.readUInt32LE(28) === 32000
		&& audio.readUInt16LE(32) === 2
		&& audio.readUInt16LE(34) === 16
		&& audio.toString('ascii', 36, 40) === 'data'
		&& audio.readUInt32LE(4) === audio.length - 8
		&& audio.readUInt32LE(40) === audio.length - 44
		&& (audio.length - 44) % 2 === 0;
	if (!ok) throw new Error(VOICE_REASONS.INVALID_AUDIO);
	const seconds = (audio.length - 44) / 32000;
	if (seconds > maxDurationSeconds) throw new Error(VOICE_REASONS.AUDIO_TOO_LONG);
	return seconds;
}

/**
 * 校验一次转写请求，返回供网关调用的规范输入。校验失败抛稳定 reason。
 * 只接受显式 providerId；不允许"默认/自动选择"（避免静默切换服务）。
 */
export function validateTranscriptionRequest(request, caps) {
	const limits = normalizeLimits(caps);
	if (!request || typeof request !== 'object') throw new Error(VOICE_REASONS.INVALID_AUDIO);
	const providerId = typeof request.providerId === 'string' ? request.providerId : '';
	if (!providerId) throw new Error(VOICE_REASONS.UNKNOWN_PROVIDER);
	const known = Array.isArray(caps?.providers)
		? caps.providers.some((p) => p && p.id === providerId) : false;
	if (!known) throw new Error(VOICE_REASONS.UNKNOWN_PROVIDER);
	const audio = decodeCanonicalBase64(request.audioBase64, limits.maxAudioBytes);
	if (!audio) throw new Error(VOICE_REASONS.INVALID_AUDIO);
	const audioSeconds = validateCanonicalWave(audio, limits.maxDurationSeconds);
	const language = typeof request.language === 'string' && request.language.length <= 32
		? request.language : undefined;
	return {
		providerId,
		language,
		audioSeconds,
		// 不返回 base64 给日志/事件；调用方用原始 buffer 直接送 provider。
		audio,
	};
}

/**
 * 把 provider 的转写结果投影成只含文字与时长的对象（无音频、无凭据、无路径）。
 */
export function projectTranscript(result) {
	if (!result || typeof result !== 'object' || typeof result.text !== 'string') {
		throw new Error(VOICE_REASONS.TRANSCRIPTION_FAILED);
	}
	const ms = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
	return {
		text: result.text.slice(0, 20000),
		audioSeconds: ms(result.audioSeconds),
		inferenceSeconds: ms(result.inferenceSeconds),
	};
}

/** 供端点登记与测试断言的能力键。 */
export const VOICE_CAPABILITY_KEY = 'speech';
