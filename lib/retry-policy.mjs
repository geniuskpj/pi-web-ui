// retry-policy.mjs — transient provider failure backoff, shared by AgentHub + tests.
// A retry still resumes at the failure point; this module decides ONLY how long to wait.
export const AUTO_RETRY_DELAYS_MS = Object.freeze([3_000, 6_000, 9_000, 10_000, 30_000]);
export const AUTO_RETRY_DEFAULTS = Object.freeze({
	attempts: 5,
	delayMs: 3_000,
	maxDelayMs: 30_000,
});
export const RETRY_AFTER_CAP_MS = 300_000;
export const MAX_JITTER_MS = 5_000;

/**
 * Default waits are exactly 3s, 6s, 9s, 10s, 30s (later attempts repeat 30s).
 * Custom base delays retain exponential backoff (base, 2×base, 4×base…, capped).
 * Retry-After wins when longer (up to five minutes), then 10–20% jitter is added.
 * NVIDIA `queue max_wait_ms limit reached (current=X, limit=Y)` is an ADMISSION cap, not a
 * sleep hint (arena guidance 2026-12-06): do NOT wait X ms. But a queue-saturated router is
 * exactly what retry storms feed, so on that body the first hop is skipped (attempt treated
 * as ≥2 → first retry lands at ~6s instead of 3s).
 * `random` is injectable for deterministic tests; returning timing parts keeps the policy
 * observable without coupling it to runtime countdowns (which use waitMs as before).
 */
export function retryWaitMs({ attempt = 1, delayMs, maxDelayMs = AUTO_RETRY_DEFAULTS.maxDelayMs, errorMessage = "", random = Math.random } = {}) {
	const text = String(errorMessage || "");
	// NVIDIA router admission failure (queue max_wait_ms limit reached). current/limit are the
	// queue cap, NOT a Retry-After — do not turn them into a fixed sleep. Only flag it so the
	// first backoff hop is skipped and we do not immediately re-stampede the full queue.
	const queueLimited = /max_wait_ms[\s\S]*?limit reached/i.test(text);
	const n = Math.max(queueLimited ? 2 : 1, Math.floor(Number(attempt) || 1));
	const base = Math.max(0, Number(delayMs) || 0);
	const cap = Math.max(base, Number(maxDelayMs) || 0);
	const useDefaultSchedule = base === AUTO_RETRY_DEFAULTS.delayMs && cap === AUTO_RETRY_DEFAULTS.maxDelayMs;
	const backoffMs = useDefaultSchedule
		? AUTO_RETRY_DELAYS_MS[Math.min(n - 1, AUTO_RETRY_DELAYS_MS.length - 1)]
		: Math.min(cap, base * (2 ** Math.min(20, n - 1)));
	const ra = /retry[- ]?after[^0-9]{0,6}(\d{1,3})/i.exec(text);
	const retryAfterMs = ra ? Math.min(RETRY_AFTER_CAP_MS, Number(ra[1]) * 1000) : 0;
	const requestedMs = Math.max(backoffMs, retryAfterMs);
	const r = Math.max(0, Math.min(0.999999, Number(random) || 0));
	const jitterMs = requestedMs ? Math.min(MAX_JITTER_MS, Math.floor(requestedMs * (0.1 + r * 0.1))) : 0;
	return { waitMs: requestedMs + jitterMs, backoffMs, retryAfterMs, jitterMs, queueLimited };
}
