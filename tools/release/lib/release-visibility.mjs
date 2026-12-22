#!/usr/bin/env node
// 发布可见性等待（#221 R03，单人发布流程）。
//
// 需求（#221 R03）：
//   - **每制品从发布请求时刻独立 60 分钟只读等待**（carrier 与 plugin 互不共享起点）；
//   - 等待期间**只读轮询**（`npm view` 类查询），绝不重新 publish；
//   - 超时＝结果未知：保留 unknown 并阻断后续发布/恢复，不得把超时当作「未发布」；
//   - **总预算包含构建和两端等待**：单制品等待上限 = min(请求+60 分钟, 总预算截止)。
//
// 本模块只放**纯判定**（时间预算 + 轮询循环），CLI（release-gate `wait-visible`）负责
// 用只读 npm 适配器取样；没有任何写入原语，因此「等待里重发」在结构上不可达。
import { isRfc3339Utc, reason } from "./release-policy.mjs";

/** 单制品等待上限（分钟）。#221 R03 规定的默认值。 */
export const DEFAULT_ARTIFACT_WAIT_MINUTES = 60;

/**
 * 一次发布 run 的总预算（分钟）：包含构建 + 双端各自最多 60 分钟的等待。
 * 190 = 构建最坏约 70 分钟 + 双端等待 120 分钟；job timeout 需 ≥ 该值（见 publish-npm.yml）。
 */
export const DEFAULT_TOTAL_BUDGET_MINUTES = 190;

/** 轮询间隔（秒）。只读查询，10 秒足够且不会给 registry 造成压力。 */
export const DEFAULT_POLL_INTERVAL_SECONDS = 10;

function positiveMinutes(value) {
	return Number.isSafeInteger(value) && value > 0;
}

/** 解析 RFC3339 UTC（必须带 Z；本地时区字符串一律拒绝，避免 CI/本机时差）。 */
export function parseUtcInstant(value) {
	if (typeof value !== "string" || !isRfc3339Utc(value)) return null;
	const ms = Date.parse(value);
	return Number.isSafeInteger(ms) ? ms : null;
}

/**
 * 计算**单个制品**的可见性等待计划。
 *
 * deadline = min(requestedAt + waitMinutes, budgetStartedAt + budgetMinutes)
 *   - `binding="wait"`：60 分钟制品等待先到；
 *   - `binding="budget"`：总预算先到（构建把预算吃掉，或前一个制品等待过久）。
 *
 * @param {{requestedAt:string, waitMinutes?:number, budgetStartedAt?:string|null,
 *   budgetMinutes?:number, now?:number}} input
 * @returns {{ok:boolean, reasons:object[], requestedAtMs:number|null, waitMinutes:number,
 *   budgetStartedAtMs:number|null, budgetMinutes:number, waitDeadlineMs:number|null,
 *   budgetDeadlineMs:number|null, deadlineMs:number|null, binding:"wait"|"budget",
 *   expired:boolean, remainingMs:number|null}}
 */
export function visibilityPlan({
	requestedAt,
	waitMinutes = DEFAULT_ARTIFACT_WAIT_MINUTES,
	budgetStartedAt = null,
	budgetMinutes = DEFAULT_TOTAL_BUDGET_MINUTES,
	now = Date.now(),
} = {}) {
	const reasons = [];
	const requestedAtMs = parseUtcInstant(requestedAt);
	if (requestedAtMs === null) {
		reasons.push(reason("visibility-requested-at-invalid", `requestedAt=${JSON.stringify(requestedAt)} 必须是 RFC3339 UTC（带 Z）`));
	}
	if (!positiveMinutes(waitMinutes)) {
		reasons.push(reason("visibility-wait-invalid", `waitMinutes=${JSON.stringify(waitMinutes)} 必须是正整数分钟`));
	}
	if (!positiveMinutes(budgetMinutes)) {
		reasons.push(reason("visibility-budget-invalid", `budgetMinutes=${JSON.stringify(budgetMinutes)} 必须是正整数分钟`));
	}
	let budgetStartedAtMs = null;
	if (budgetStartedAt !== null && budgetStartedAt !== undefined && budgetStartedAt !== "") {
		budgetStartedAtMs = parseUtcInstant(budgetStartedAt);
		if (budgetStartedAtMs === null) {
			reasons.push(reason("visibility-budget-started-at-invalid", `budgetStartedAt=${JSON.stringify(budgetStartedAt)} 必须是 RFC3339 UTC（带 Z）`));
		}
	}
	const base = {
		ok: reasons.length === 0,
		reasons,
		requestedAtMs,
		waitMinutes,
		budgetStartedAtMs,
		budgetMinutes,
		waitDeadlineMs: null,
		budgetDeadlineMs: null,
		deadlineMs: null,
		binding: "wait",
		expired: false,
		remainingMs: null,
	};
	if (reasons.length > 0) return base;

	const waitDeadlineMs = requestedAtMs + waitMinutes * 60_000;
	// 没给预算起点时只受单制品等待约束（测试/本机场景）；CI 必须显式给预算起点。
	const budgetDeadlineMs = budgetStartedAtMs === null ? null : budgetStartedAtMs + budgetMinutes * 60_000;
	const binding = budgetDeadlineMs !== null && budgetDeadlineMs < waitDeadlineMs ? "budget" : "wait";
	const deadlineMs = binding === "budget" ? budgetDeadlineMs : waitDeadlineMs;
	const remainingMs = Math.max(0, deadlineMs - now);
	return {
		...base,
		waitDeadlineMs,
		budgetDeadlineMs,
		deadlineMs,
		binding,
		expired: remainingMs <= 0,
		remainingMs,
	};
}

/**
 * 只读轮询到可见或截止。
 *
 * 契约：
 *   - 第一次取样立即执行（发布刚返回时通常已经可见）；
 *   - 每次失败后若已到 deadline → 返回 timedOut（**不**再取样、不重发）；
 *   - sleep 永不超过剩余时间（避免越过总预算）；
 *   - 取样抛错不算可见：记录最后一次错误（脱敏后的 message），继续等到截止。
 *
 * @param {{isVisible:function():Promise<boolean>|boolean, deadlineMs:number,
 *   intervalMs?:number, now?:function():number, sleep?:function(number):Promise<void>,
 *   maxAttempts?:number}} input
 * @returns {Promise<{visible:boolean, timedOut:boolean, attempts:number, waitedMs:number,
 *   lastError:string|null, reason:object|null}>}
 */
export async function pollVisibility({
	isVisible,
	deadlineMs,
	intervalMs = DEFAULT_POLL_INTERVAL_SECONDS * 1000,
	now = Date.now,
	sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	maxAttempts = 100_000,
} = {}) {
	const startedAt = now();
	let attempts = 0;
	let lastError = null;
	if (typeof isVisible !== "function") {
		return {
			visible: false,
			timedOut: false,
			attempts,
			waitedMs: 0,
			lastError: "isVisible-missing",
			reason: reason("visibility-probe-missing", "pollVisibility 需要 isVisible 回调（只读取样）"),
		};
	}
	for (;;) {
		attempts += 1;
		let visible = false;
		try {
			visible = (await isVisible()) === true;
		} catch (error) {
			lastError = String(error?.message ?? error).slice(0, 300);
			visible = false;
		}
		if (visible) {
			return { visible: true, timedOut: false, attempts, waitedMs: Math.max(0, now() - startedAt), lastError: null, reason: null };
		}
		const current = now();
		if (current >= deadlineMs) {
			return {
				visible: false,
				timedOut: true,
				attempts,
				waitedMs: Math.max(0, current - startedAt),
				lastError,
				reason: reason("release-visibility-unknown", `可见性等待截止时仍不可见（已等待 ${Math.round((current - startedAt) / 1000)} 秒）；不得重发，结果按 unknown 阻断`),
			};
		}
		if (attempts >= maxAttempts) {
			return {
				visible: false,
				timedOut: false,
				attempts,
				waitedMs: Math.max(0, current - startedAt),
				lastError,
				reason: reason("visibility-attempts-exhausted", `轮询次数达到上限 ${maxAttempts} 仍不可见；按 unknown 阻断`),
			};
		}
		const sleepMs = Math.max(0, Math.min(intervalMs, deadlineMs - current));
		if (sleepMs > 0) await sleep(sleepMs);
	}
}
