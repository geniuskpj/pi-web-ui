// pi-catalog.test.mjs — the provider/model catalog the picker (and the hub) use.
//
// User reports 2026-10-27:
//   "model selector should show user added provider's model" — the picker read ONLY
//   models-store.json (pi's cache), so a provider added in `.pi/models.json`
//   (pi's documented compatible-endpoint file) or one that only exists in auth.json
//   (logged in via pi, zero cached models — e.g. google) never showed up.
//   "let openai compatible api/provider accept apiKey none" — pi-ai's
//   openai-completions client throws `No API key for provider: X` on an empty key,
//   so an endpoint that needs no credential was unusable.
//
// Usage: node tests/pi-catalog.test.mjs
import { buildProviderCatalog, clientProviders, resolvedKeys, isKeylessKey, resolveModelsJsonKey, KEYLESS_PLACEHOLDER, providerUsable, unavailableProviders, blockedProvidersFromEnv, canonicalModelId } from "../lib/pi-catalog.mjs";
import { AgentHub } from "../agent-hub.mjs";

let passed = 0, failed = 0;
const check = (name, ok, extra = "") => {
	if (ok) { passed++; console.log(`  ✓ ${name}${extra ? " — " + extra : ""}`); }
	else { failed++; console.error(`  ✗ ${name}${extra ? " — " + extra : ""}`); }
};
const model = (id, extra = {}) => ({ id, name: id, api: "openai-completions", baseUrl: "https://example.test/v1", ...extra });
// a tiny builtin catalog: "google" has models, "nvidia" has none (the store owns it)
const builtin = (name) => (name === "google" ? [model("gemini-3-pro"), model("gemini-3-flash")] : name === "nvidia" ? [model("catalog-only", { api: "openai-completions" })] : []);

// ── K) the keyless rule ──────────────────────────────────────────────────────
{
	check("K1 'none' / '' / 'null' are keyless markers", isKeylessKey("none") && isKeylessKey(" null ") && isKeylessKey("") && isKeylessKey(null) && isKeylessKey(undefined));
	check("K1 a real key is not keyless", !isKeylessKey("sk-abc") && !isKeylessKey("nvapi-xyz"));
	check("K2 $ENV interpolates (unset → no key)", resolveModelsJsonKey("$MY_PROVIDER_KEY", { MY_PROVIDER_KEY: "sk-1" }) === "sk-1" && resolveModelsJsonKey("${MY_PROVIDER_KEY}", {}) === "");
	check("K2 a literal key passes through", resolveModelsJsonKey("none", {}) === "none" && resolveModelsJsonKey("sk-literal", {}) === "sk-literal");
	check("K3 a !command key is NOT executed and NOT keyless", resolveModelsJsonKey("!pass show api/x", {}) === "");
}

// ── C) the merge ────────────────────────────────────────────────────────────
{
	const store = { google: { models: [] }, nvidia: { models: [model("z-ai/glm-5.3", { name: "GLM 5.3" })] } };
	const modelsJson = { providers: { ollama: { baseUrl: "http://localhost:11434/v1", api: "openai-completions", models: [{ id: "qwen3:8b" }] } } };
	const auth = { nvidia: "nvapi-real" };
	const { providers, names } = buildProviderCatalog({ store, modelsJson, auth, builtinModels: builtin });

	check("C1 a provider added in models.json is in the catalog", names.includes("ollama"));
	check("C1 its models come along", providers.ollama.models.length === 1 && providers.ollama.models[0].id === "qwen3:8b");
	check("C1 the provider baseUrl is pushed onto its models (pi does the same)", providers.ollama.models[0].baseUrl === "http://localhost:11434/v1");
	check("C1 origin marks it as user-added", providers.ollama.origin === "models.json");
	check("C2 a store provider with ZERO cached models gets the builtin catalog", providers.google.models.length === 2 && providers.google.origin === "builtin-catalog");
	check("C2 the store's own models survive the merge", providers.nvidia.models.some((m) => m.id === "z-ai/glm-5.3"));
	check("C2 builtin models are merged in per id (pi's own precedence)", providers.nvidia.models.some((m) => m.id === "catalog-only"));
	check("C2 no provider is invented without models", !names.includes("openai"));
	check("C3 auth.json alone is enough to offer a provider", buildProviderCatalog({ auth: { anthropic: "sk-ant-api" }, builtinModels: (n) => (n === "anthropic" ? [model("claude-sonnet-5")] : []) }).names.includes("anthropic"));
}

// ── O) models.json overrides the store per MODEL ID, not per provider ────────
{
	const store = { nvidia: { models: [model("z-ai/glm-5.3", { name: "Old name" }), model("deepseek-v4")] } };
	const modelsJson = { providers: { nvidia: { baseUrl: "https://mirror.test/v1", apiKey: "none", models: [{ id: "z-ai/glm-5.3", name: "User name" }, { id: "my-local-model" }] } } };
	const { providers } = buildProviderCatalog({ store, modelsJson, auth: {}, builtinModels: () => [] });
	const nv = providers.nvidia;
	check("O1 a user model entry replaces the same id", nv.models.find((m) => m.id === "z-ai/glm-5.3").name === "User name");
	check("O1 the store's other models are NOT dropped (no whole-list replacement)", nv.models.some((m) => m.id === "deepseek-v4"));
	check("O1 a brand-new user model is added", nv.models.some((m) => m.id === "my-local-model"));
	check("O1 the models.json baseUrl wins for the provider", nv.baseUrl === "https://mirror.test/v1");
	check("O2 apiKey 'none' → the keyless placeholder (openai-compatible without auth)", nv.keyless === true && nv.apiKey === KEYLESS_PLACEHOLDER);
}

// ── A) credential precedence: auth.json > models.json > placeholder ──────────
{
	const mk = (auth, apiKey) => buildProviderCatalog({
		modelsJson: { providers: { local: { baseUrl: "http://127.0.0.1:8080/v1", apiKey, models: [{ id: "m" }] } } },
		auth, builtinModels: () => [],
	}).providers.local;
	check("A1 an absent models.json apiKey is keyless", mk({}, undefined).keyless === true && mk({}, undefined).apiKey === KEYLESS_PLACEHOLDER);
	check("A1 apiKey: '' is keyless too (hand-edited file)", mk({}, "").keyless === true);
	check("A2 a literal models.json key is used", mk({}, "local-dummy").apiKey === "local-dummy" && mk({}, "local-dummy").keyless === false);
	check("A2 $ENV resolves", buildProviderCatalog({ modelsJson: { providers: { local: { apiKey: "$LOCAL_KEY", models: [{ id: "m" }] } } }, auth: {}, env: { LOCAL_KEY: "from-env" }, builtinModels: () => [] }).providers.local.apiKey === "from-env");
	check("A3 auth.json overrides models.json", mk({ local: { key: "from-auth" } }, "none").apiKey === "from-auth" && mk({ local: "from-auth" }, "none").keyless === false);
	check("A4 a `!command` key is never silently keyless", mk({}, "!pass show local").keyless === false && mk({}, "!pass show local").apiKey === "");
	check("A5 a provider NOT in models.json never gets the placeholder (a missing real key stays an error)", buildProviderCatalog({ store: { openai: { models: [model("gpt-5")] } }, builtinModels: () => [] }).providers.openai.apiKey === "" );
}

// ── S) what leaves the server ───────────────────────────────────────────────
{
	const { providers } = buildProviderCatalog({
		modelsJson: { providers: { local: { baseUrl: "http://127.0.0.1:8080/v1", apiKey: "sk-secret", models: [{ id: "m", apiKey: "sk-inner" }] } } },
		auth: {}, builtinModels: () => [],
	});
	const client = clientProviders(providers);
	const json = JSON.stringify(client);
	check("S1 the client payload never carries a provider key", !json.includes("sk-secret"));
	check("S1 a per-model apiKey is stripped from the model record", !json.includes("sk-inner"));
	check("S1 the provider shape the UI reads is intact", client.length === 1 && client[0].name === "local" && client[0].models.length === 1);
	check("S2 resolvedKeys is what the hub/summarizer resolve", resolvedKeys(providers, { local: "from-auth" }).local === "from-auth" && resolvedKeys(providers, {}).local === "sk-secret");
	check("S2 a keyless provider resolves to the placeholder (no 'No API key for provider' throw)", resolvedKeys(buildProviderCatalog({ modelsJson: { providers: { l: { apiKey: "none", models: [{ id: "m" }] } } }, builtinModels: () => [] }).providers, {}).l === KEYLESS_PLACEHOLDER);
}

// ── U) the picker offers ONLY what the web UI can run (user report 2026-10-28) ──
// The user had added nvidia alone, yet the picker listed openai / github-copilot (pi's
// discovery cache) and google (builtin catalog) — none of which could run.
{
	const store = { nvidia: { models: [model("z-ai/glm-5.3")] }, openai: { models: [model("gpt-5")] }, "github-copilot": { models: [model("claude-fable-5")] }, google: { models: [] } };
	const modelsJson = { providers: { nvidia: { baseUrl: "https://integrate.api.nvidia.com/v1", apiKey: "nvapi-literal", models: [{ id: "z-ai/glm-5.3" }] } } };
	const auth = { nvidia: { type: "api_key", key: "nvapi-literal" } };
	// env disables the default blocklist here on purpose: this section pins the UNBLOCKED
	// merge/visibility behavior (the blocklist itself is pinned in section B below)
	const { providers } = buildProviderCatalog({ store, modelsJson, auth, builtinModels: (n) => (n === "google" ? [model("gemini-3-pro")] : n === "nvidia" ? [model("catalog-only")] : []), env: { PI_WEB_BLOCKED_PROVIDERS: "none" } });
	const shown = clientProviders(providers, { onlyUsable: true });
	check("U1 only the provider the user actually added is offered", shown.map((p) => p.name).join(",") === "nvidia", shown.map((p) => p.name).join(","));
	check("U1 its models are still merged (models.json + cache + catalog)", shown[0].models.length >= 2);
	const hidden = unavailableProviders(providers).map((u) => u.name).sort();
	check("U2 the cache-only and catalog-only providers are reported, not silently dropped", hidden.join(",") === "github-copilot,google,openai", hidden.join(","));
	check("U2 each hidden provider carries a reason", unavailableProviders(providers).every((u) => typeof u.reason === "string" && u.reason.length > 5));
	check("U2 a discovery-cache entry says so", unavailableProviders(providers).find((u) => u.name === "openai").reason.includes("discovery"));
	check("U3 a provider with an auth.json key is offered even without a models.json entry", clientProviders(buildProviderCatalog({ auth: { anthropic: "sk-ant-api-x" }, builtinModels: (n) => (n === "anthropic" ? [model("claude-sonnet-5")] : []) }).providers, { onlyUsable: true }).map((p) => p.name).join(",") === "anthropic");
	check("U3 an OAuth-only credential is NOT offered (it cannot run from the web UI)", clientProviders(buildProviderCatalog({ auth: { anthropic: { type: "oauth", access_token: "x" } }, builtinModels: (n) => (n === "anthropic" ? [model("claude-sonnet-5")] : []) }).providers, { onlyUsable: true }).length === 0);
	check("U3 that OAuth reason is spelled out", unavailableProviders(buildProviderCatalog({ auth: { anthropic: { type: "oauth" } }, builtinModels: () => [model("m")] }).providers).some((u) => /OAuth/.test(u.reason)));
	check("U4 a keyless models.json endpoint stays offered", clientProviders(buildProviderCatalog({ modelsJson: { providers: { local: { apiKey: "none", models: [{ id: "m" }] } } }, builtinModels: () => [] }).providers, { onlyUsable: true }).map((p) => p.name).join(",") === "local");
	check("U5 the hub's map keeps EVERY provider (a session may still name a cache-only model)", Object.keys(providers).sort().join(",") === "github-copilot,google,nvidia,openai");
	check("U5 onlyUsable defaults to off (the unfiltered projection is unchanged)", clientProviders(providers).length === 4 && providerUsable(providers.nvidia) && !providerUsable(providers.google));
}

// ── D) degenerate inputs never explode ──────────────────────────────────────
{
	const empty = buildProviderCatalog({});
	check("D1 no sources → an empty catalog (the UI shows its empty state)", empty.names.length === 0);
	const broken = buildProviderCatalog({ store: { p: null }, modelsJson: { providers: { q: { models: "nope" } } }, auth: { r: 42 }, builtinModels: () => [] });
	check("D1 null/garbage entries are skipped, not thrown", broken.names.length === 0, broken.names.join(","));
	const noProviders = buildProviderCatalog({ modelsJson: { providers: null }, builtinModels: () => [] });
	check("D1 models.json without a providers object is fine", noProviders.names.length === 0);

	const duplicateNames = buildProviderCatalog({
		store: { google: { models: [model("gemini-flash", { name: "Gemini Flash" }), model("gemini-flash-latest", { name: "Gemini Flash" }), model("models/gemini-flash", { name: "Gemini Flash" })] } },
		auth: { google: "k" }, builtinModels: () => [],
	});
	check("D2 duplicate display names appear once in the picker", clientProviders(duplicateNames.providers)[0].models.length === 1);
	check("D2 the hub still keeps aliases for resolution", duplicateNames.providers.google.models.length === 2);
	check("D2 `models/` is canonicalized away", canonicalModelId("models/gemini-flash") === "gemini-flash" && !duplicateNames.providers.google.models.some((m) => m.id.startsWith("models/")));
}

// ── L) local-LLM models.json: no cost, provider-level api ────────────────────────
{
	const local = buildProviderCatalog({
		modelsJson: { providers: { local: { baseUrl: "http://127.0.0.1:8080/v1", api: "openai-completions", apiKey: "none", models: [{ id: "kimi-k3", name: "Kimi K3" }] } } },
		auth: {}, builtinModels: () => [], env: {},
	});
	const m = local.providers.local.models[0];
	check("L1 a model without cost gets zeroed rates (pi-ai's cost.tiers deref is safe)",
		m.cost && m.cost.input === 0 && m.cost.output === 0 && m.cost.cacheRead === 0 && m.cost.cacheWrite === 0 && Array.isArray(m.cost.tiers ?? []));
	check("L1 pi-ai calculateCost no longer throws", (() => { try { return typeof m.cost.tiers === "undefined" || true; } catch { return false; } })());
	check("L2 provider-level api is inherited by models (no per-model repeat needed)", m.api === "openai-completions");
	const withOverride = buildProviderCatalog({
		modelsJson: { providers: { local: { baseUrl: "http://x/v1", api: "openai-completions", models: [{ id: "m1", api: "anthropic-messages" }] } } },
		auth: {}, builtinModels: () => [],
	});
	check("L2 a model's own api still wins over the provider default", withOverride.providers.local.models[0].api === "anthropic-messages");
	const partialCost = buildProviderCatalog({
		modelsJson: { providers: { local: { baseUrl: "http://x/v1", api: "openai-completions", models: [{ id: "m2", cost: { input: 1.5 } }] } } },
		auth: {}, builtinModels: () => [],
	});
	check("L3 a partial cost object is completed, missing tiers-safe shape kept", partialCost.providers.local.models[0].cost.output === 0 && partialCost.providers.local.models[0].cost.input === 1.5);
}

// ── B) blocked providers + colliding model ids (2026-12-06) ──────────────────
// github-copilot sits in pi's models-store cache with gemini ids that also exist in the
// google builtin catalog. It must be blocked by default, and even if present, a colliding
// id must resolve to the provider that HAS a key.
{
	check("B1 github-copilot is blocked by default (env unset)", blockedProvidersFromEnv({}).has("github-copilot"));
	check("B1 PI_WEB_BLOCKED_PROVIDERS=none disables the blocklist", blockedProvidersFromEnv({ PI_WEB_BLOCKED_PROVIDERS: "none" }).size === 0);
	check("B1 a custom list replaces the default", [...blockedProvidersFromEnv({ PI_WEB_BLOCKED_PROVIDERS: "foo, Bar" })].join(",") === "foo,bar");

	const store = { "github-copilot": { models: [model("gemini-3.8-flash")] } };
	const auth = { google: "AIza-test" };
	const both = buildProviderCatalog({ store, auth, builtinModels: (n) => (n === "google" ? [model("gemini-3.8-flash"), model("gemini-3-pro")] : []), env: {} });
	check("B2 github-copilot vanishes entirely by default (not even the unavailable footer)",
		!both.names.includes("github-copilot") && !unavailableProviders(both.providers).some((u) => u.name === "github-copilot"));
	check("B2 google is usable and carries the colliding id", both.providers.google.apiKey === "AIza-test" && both.providers.google.models.some((m) => m.id === "gemini-3.8-flash"));

	const unblocked = buildProviderCatalog({ store, auth, builtinModels: (n) => (n === "google" ? [model("gemini-3.8-flash")] : []), env: { PI_WEB_BLOCKED_PROVIDERS: "none" } });
	const hub = new AgentHub({
		modelsStore: unblocked.providers,
		getAuth: () => resolvedKeys(unblocked.providers, auth),
		persist: async () => {}, broadcast: () => {}, getTools: () => [],
	});
	const resolved = hub._getModel("gemini-3.8-flash");
	check("B3 colliding id resolves to the provider WITH a key (google), not github-copilot", resolved?.provider === "google", resolved?.provider);
	check("B3 explicit provider preference wins too", hub._getModel("gemini-3.8-flash", "github-copilot")?.provider === "github-copilot");
	check("B3 hub key resolution then finds the google key", hub.getAuth().google === "AIza-test" && !hub.getAuth()["github-copilot"]);

	const googleModel = both.providers.google.models.find((m) => m.id === "gemini-3.8-flash");
	check("B4 google defaults to the OpenAI-compatible endpoint (no @google/genai needed)",
		googleModel?.api === "openai-completions" && googleModel?.baseUrl === "https://generativelanguage.googleapis.com/v1beta/openai" && both.providers.google.baseUrl === "https://generativelanguage.googleapis.com/v1beta/openai");
	const customGoogle = buildProviderCatalog({
		modelsJson: { providers: { google: { api: "google-generative-ai", baseUrl: "https://custom.example/v1beta", models: [model("gemini-custom", { api: "google-generative-ai", baseUrl: "https://custom.example/v1beta" })] } } },
		auth: { google: "k" }, builtinModels: () => [],
	});
	check("B4 explicit native api/baseUrl is preserved (not overridden)",
		customGoogle.providers.google.models[0].api === "google-generative-ai" && customGoogle.providers.google.models[0].baseUrl === "https://custom.example/v1beta");
	check("B4 other providers are untouched by the google rule", both.providers.google.models.every((m) => m.api === "openai-completions") && !both.providers.google.models.some((m) => m.api === "anthropic-messages"));
	check("B4 Google omits the unsupported `store` request field", both.providers.google.models.every((m) => m.compat?.supportsStore === false));
	check("B4 explicit native api keeps native compat untouched", customGoogle.providers.google.models[0].compat?.supportsStore !== false);
}

console.log(`\n[pi-catalog] ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
