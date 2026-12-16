// thinking-levels.test.mjs — models.json thinkingLevelMap → picker options + valid state.
// Hermetic: pure rules plus an AgentHub with an inert catalog; no provider calls.
import assert from "node:assert/strict";
import { AgentHub } from "../agent-hub.mjs";
import { DEFAULT_THINKING_LEVELS, clampThinkingLevelForModel, supportedThinkingLevels } from "../lib/thinking-levels.mjs";

let passed = 0;
const check = (name, condition) => {
	assert.ok(condition, name);
	passed++;
	console.log(`  ✓ ${name}`);
};

check("T1 no map preserves the web UI's six default efforts",
	JSON.stringify(supportedThinkingLevels({ id: "plain" })) === JSON.stringify(DEFAULT_THINKING_LEVELS));
check("T2 an empty map keeps off…high and hides opt-in xhigh/max",
	JSON.stringify(supportedThinkingLevels({ thinkingLevelMap: {} })) === JSON.stringify(["off", "minimal", "low", "medium", "high"]));
check("T3 null hides a default level; explicit xhigh/max are offered",
	JSON.stringify(supportedThinkingLevels({ thinkingLevelMap: { minimal: null, xhigh: "xhigh", max: "max" } })) === JSON.stringify(["off", "low", "medium", "high", "xhigh", "max"]));
check("T4 non-string opt-in values do not expose xhigh/max",
	JSON.stringify(supportedThinkingLevels({ thinkingLevelMap: { xhigh: true, max: null } })) === JSON.stringify(["off", "minimal", "low", "medium", "high"]));
check("T5 clamping prefers the nearest supported higher effort",
	clampThinkingLevelForModel({ thinkingLevelMap: { high: null, xhigh: "xhigh" } }, "high") === "xhigh");
check("T6 clamping falls back downward when no higher effort exists",
	clampThinkingLevelForModel({ thinkingLevelMap: { high: null } }, "xhigh") === "medium");
check("T7 max is valid only when explicitly mapped",
	clampThinkingLevelForModel({ thinkingLevelMap: { max: "provider-max" } }, "max") === "max" &&
	clampThinkingLevelForModel({ thinkingLevelMap: {} }, "max") === "high");

const models = [
	{ id: "base", api: "openai-completions", provider: "test", reasoning: true },
	{ id: "mapped", api: "openai-completions", provider: "test", reasoning: true, thinkingLevelMap: { high: null, xhigh: "xhigh", max: "max" } },
];
const hub = new AgentHub({
	modelsStore: { test: { name: "test", models } },
	persist: async () => {}, broadcast: () => {}, getTools: () => [],
});
const id = "thinking-levels-test";
hub.getSession(id, { modelId: "mapped", thinkingLevel: "high" });
check("T8 hub clamps restored/initial effort against the selected model",
	hub.sessions.get(id).agent.state.thinkingLevel === "xhigh");
hub.setThinkingLevel(id, "high");
check("T9 hub also clamps direct effort changes",
	hub.sessions.get(id).agent.state.thinkingLevel === "xhigh" && hub.sessions.get(id).thinkingLevel === "xhigh");
hub.setThinkingLevel(id, "max");
hub.setModel(id, "base");
check("T10 model changes carry a valid effort into the new model",
	hub.sessions.get(id).agent.state.thinkingLevel === "xhigh" && hub.sessions.get(id).thinkingLevel === "xhigh");

console.log(`\n[thinking-levels] ${passed} passed`);
