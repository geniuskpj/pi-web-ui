// Thinking-effort choices for the composer, Settings and the server hub.
//
// models.json's thinkingLevelMap follows pi's provider mapping rules:
//   - null hides a level;
//   - off through high keep their provider default when omitted;
//   - xhigh and max are opt-in and need an explicit provider string.
//
// Web UI compatibility rule (user request): when the map is absent, keep the
// six choices this UI has always offered instead of hiding xhigh. `max` joins
// the list only when the model explicitly maps it.

export const DEFAULT_THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh"]);
export const THINKING_LEVEL_ORDER = Object.freeze([...DEFAULT_THINKING_LEVELS, "max"]);
const OPT_IN_LEVELS = new Set(["xhigh", "max"]);

/** Efforts that may be offered for one catalog model. */
export function supportedThinkingLevels(model) {
	const map = model?.thinkingLevelMap;
	if (!map || typeof map !== "object" || Array.isArray(map)) return [...DEFAULT_THINKING_LEVELS];
	return THINKING_LEVEL_ORDER.filter((level) => {
		const mapped = map[level];
		if (mapped === null) return false;
		if (OPT_IN_LEVELS.has(level)) return typeof mapped === "string" && mapped.length > 0;
		return true;
	});
}

/** Keep a restored/model-switch effort valid, preferring the nearest higher level. */
export function clampThinkingLevelForModel(model, requested) {
	const levels = supportedThinkingLevels(model);
	const level = String(requested || "high");
	if (levels.includes(level)) return level;
	const requestedIndex = THINKING_LEVEL_ORDER.indexOf(level);
	if (requestedIndex >= 0) {
		for (let i = requestedIndex + 1; i < THINKING_LEVEL_ORDER.length; i++) {
			if (levels.includes(THINKING_LEVEL_ORDER[i])) return THINKING_LEVEL_ORDER[i];
		}
		for (let i = requestedIndex - 1; i >= 0; i--) {
			if (levels.includes(THINKING_LEVEL_ORDER[i])) return THINKING_LEVEL_ORDER[i];
		}
	}
	if (levels.includes("high")) return "high";
	return levels[0] || "off";
}
