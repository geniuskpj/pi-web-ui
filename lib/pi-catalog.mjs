/**
 * pi-catalog.mjs — the model/provider catalog the web UI offers.
 *
 * WHY (user reports 2026-10-27):
 *   - "model selector should show user added provider's model": the picker read ONLY
 *     `models-store.json` (pi's own discovery CACHE). A provider the user added —
 *     `models.json` (pi's documented "configure a compatible endpoint" file) or a
 *     provider they merely logged into (auth.json, store entry with zero models, e.g.
 *     google) — never appeared, or appeared with an empty model list.
 *   - "let openai compatible api/provider accept apiKey none": an endpoint that needs
 *     no credential (local llama.cpp / vLLM / Ollama / a header-authenticated proxy)
 *     could not be used at all — pi-ai's openai-completions client throws
 *     `No API key for provider: X` when the key string is empty. `apiKey: "none"`
 *     (or an absent key on a models.json provider) is now legitimate.
 *
 * Precedence mirrors pi: auth.json > models.json `apiKey` > keyless placeholder,
 * and models.json (user-authored) > models-store.json (cache) > builtin catalog,
 * per MODEL ID (a user entry replaces the same id, never the whole provider list).
 *
 * Pure — no fs, no process (env + readers are injected) so tests/pi-catalog.test.mjs
 * can pin every rule.
 */

/** The dummy key that keeps an openai-compatible client constructible. It travels as
 *  `Authorization: Bearer none`, which an endpoint that needs no auth ignores. */
export const KEYLESS_PLACEHOLDER = "none";

/** Is this declared key a "needs no credential" marker? '' too (an empty string in
 *  models.json is what a hand-edited file looks like). */
export function isKeylessKey(raw) {
	if (raw == null) return true;
	const v = String(raw).trim().toLowerCase();
	return v === "" || v === "none" || v === "null" || v === "no" || v === "nokey" || v === "no-key" || v === "-" || v === "false";
}

/** `$NAME` / `${NAME}` → env (empty when unset, i.e. "no key yet"); a literal key
 *  passes through. `!command` keys are pi's per-request feature and are NOT executed
 *  here — the web UI has no key-command runner, and the placeholder would turn a
 *  missing credential into a confusing 401, so report it as unresolved. */
export function resolveModelsJsonKey(raw, env = {}) {
	if (raw == null) return "";
	const v = String(raw).trim();
	if (!v) return "";
	if (v.startsWith("!")) return "";
	const m = v.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/);
	if (m) return String(env[m[1]] ?? "");
	return v;
}

const str = (v) => (typeof v === "string" ? v : "");

// Google offers an OpenAI-compatible Chat Completions endpoint. Using it means the
// @google/genai stub NEVER has to be constructed (nvidia-only build intentionally ships
// no real GenAI SDK) and no extra client code is needed: pi-ai's existing
// openai-completions client handles auth + streaming + retries. Override ONLY when the
// user did not explicitly choose another `api` in models.json.
export const GOOGLE_OPENAI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

/**
 * Providers that must never be offered or resolved, even if pi's discovery cache
 * (`models-store.json`) lists them. Default: `github-copilot` — its cache entry carries
 * colliding model ids (e.g. gemini-3.8-flash, gemini-4-argon) and it is unusable without
 * billing, so resolving such an id to it produced "No API key for provider: github-copilot".
 * `PI_WEB_BLOCKED_PROVIDERS` overrides (comma-separated; `none`/`off`/empty = block nothing).
 */
export function blockedProvidersFromEnv(env = {}) {
	const raw = env.PI_WEB_BLOCKED_PROVIDERS;
	const v = raw === undefined ? "github-copilot" : String(raw).trim().toLowerCase();
	if (!v || v === "none" || v === "off") return new Set();
	return new Set(v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}

/** One model entry, normalized: the provider name is authoritative (pi's catalog and
 *  models.json both allow a per-model provider field to be absent) and the model's
 *  own baseUrl wins over the provider's.
 *  A model's `api` defaults to the provider's `api` when the provider declares one
 *  (so models.json entries do not need to repeat `"api": "openai-completions"`).
 *  `cost` is optional for local endpoints: pi-ai's cost calculator dereferences
 *  `model.cost.tiers`, so a model with NO cost crashes with
 *  "Cannot read properties of undefined (reading 'tiers')" (user report 2026-12-06).
 *  Default to zeroed local rates — the display simply shows $0.00. */
export function canonicalModelId(id) {
    return String(id || "").trim().replace(/^models\//i, "");
}
const ZERO_COST = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

function normalizeModel(m, provider, providerBaseUrl, providerApi) {
    const out = { ...m, id: canonicalModelId(m.id), provider };
    if (typeof out.name === "string") out.name = out.name.replace(/^models\//i, "");
    if (!out.baseUrl && providerBaseUrl) out.baseUrl = providerBaseUrl;
    if (!out.api && providerApi) out.api = providerApi; // inherit provider-level api (locals do not repeat it per model)
    // cost is optional for local models; pi-ai dereferences model.cost unconditionally
    if (!out.cost || typeof out.cost !== "object") out.cost = { ...ZERO_COST };
    else out.cost = { ...ZERO_COST, ...out.cost };
	// credentials are resolved at the PROVIDER level and never travel in a model record
	delete out.apiKey;
	delete out.api_key;
	return out;
}

/**
 * Merge every source into ONE provider map.
 * @param {object} args
 * @param {object} args.store      parsed models-store.json ({name:{models:[…]}})
 * @param {object} args.modelsJson parsed .pi/models.json ({providers:{name:{…}}})
 * @param {object} args.auth       parsed auth.json ({provider: key|{key}})
 * @param {(name:string)=>any[]} args.builtinModels  pi-ai builtin catalog lookup
 * @param {Record<string,string>} args.env  environment (for $VAR interpolation)
 * @returns {{providers: Record<string,{name,baseUrl,api,models,apiKey,keyless,origin,modelCount}>, names: string[]}}
 */
export function buildProviderCatalog({ store = {}, modelsJson = {}, auth = {}, builtinModels = () => [], env = {}, blocked = blockedProvidersFromEnv(env) } = {}) {
	const custom = (modelsJson && typeof modelsJson === "object" && modelsJson.providers) || {};
	const names = [...new Set([...Object.keys(store || {}), ...Object.keys(custom), ...Object.keys(auth || {})])]
		.filter((n) => !blocked.has(String(n).toLowerCase())); // blocked providers vanish entirely (picker + hub map) — not even the "hidden" footer
	const providers = {};
	for (const name of names) {
		const c = custom[name] || {};
		const customModels = Array.isArray(c.models) ? c.models.filter((m) => m && m.id) : [];
		const overrides = Array.isArray(c.modelOverrides) ? c.modelOverrides.filter((m) => m && m.id) : [];
		const googleOpenAI = name === "google" && !str(c.api); // no explicit native api → OpenAI-compatible
		const customBaseUrl = str(c.baseUrl || c.base_url);
		const providerBaseUrl = customBaseUrl || (googleOpenAI ? GOOGLE_OPENAI_BASE_URL : "");
		const providerApi = str(c.api);
		const byId = new Map();
		const add = (raw) => {
			if (!raw || !raw.id) return;
			const model = normalizeModel(raw, name, providerBaseUrl || str(raw.baseUrl), providerApi);
			if (googleOpenAI) {
				model.api = "openai-completions"; // bypass @google/genai entirely
				if (!customBaseUrl) model.baseUrl = GOOGLE_OPENAI_BASE_URL; // native catalog URLs must not leak through
				// Google's OpenAI endpoint rejects pi-ai's optional `store` field with
				// 400 "Unknown name 'store': Cannot find field" (user report 2026-12-06).
				// Preserve other compat flags but force this one OFF so buildParams omits it.
				model.compat = { ...(model.compat || {}), supportsStore: false };
			}
			const prev = byId.get(model.id);
			const merged = { ...(prev || {}), ...model }; // later source = override, per id
			// (astra catalog review + neon S4 refinement) cost merge semantics:
			//  * override WITHOUT a cost field → keep the base's real cost (normalizeModel zeroed
			//    the absent cost, so a bare spread displayed $0.00 for a priced model)
			//  * override WITH a cost object → PER-FIELD merge over the base: {input:5} keeps the
			//    base's output/cache rates, and an explicit 0 stays an intentional $0
			const zeroCost = (c) => !c || (!Number(c.input) && !Number(c.output));
			if (prev) {
				// (the per-field merge reads RAW.cost, not model.cost — normalizeModel already
				// zero-filled absent fields, which would re-clobber the base's real rates)
				if (raw.cost == null) { if (zeroCost(model.cost) && !zeroCost(prev.cost)) merged.cost = prev.cost; }
				else merged.cost = { ...(prev.cost || {}), ...(raw.cost || {}) };
			}
			byId.set(model.id, merged);
		};
		// weakest → strongest: builtin catalog, pi's store cache, user models.json, modelOverrides
		for (const m of builtinModels(name) || []) add(m);
		for (const m of store?.[name]?.models || []) add(m);
		for (const m of customModels) add(m);
		for (const m of overrides) add(m);
		if (byId.size === 0) continue; // e.g. a store entry pi recorded before any models were known

		// KEY RESOLUTION (server-side only): auth.json > models.json apiKey > placeholder.
		// A provider that is NOT declared in models.json never gets the placeholder — a
		// missing real key must stay a clear error, not a silent anonymous request.
		const authEntry = auth?.[name];
		const authKey = typeof authEntry === "string" ? authEntry : authEntry?.key;
		// auth.json shapes: a plain string, `{key}` (api_key), or an OAuth blob with no `.key`
		// — the last one is USER-ADDED but not runnable from the web UI (see providerUsable)
		const authShape = typeof authEntry === "string" || authEntry?.key ? "key" : authEntry ? "oauth" : null;
		const declaredRaw = c.apiKey ?? c.api_key;
		const declared = resolveModelsJsonKey(declaredRaw, env);
		const fromModelsJson = Object.prototype.hasOwnProperty.call(custom, name);
		// a `!command` key is pi's per-request key source — the web UI cannot run it, and
		// treating it as keyless would turn "I have a credential, just not here yet" into a
		// silent anonymous request.
		const isCommand = typeof declaredRaw === "string" && declaredRaw.trim().startsWith("!");
		// "none" anywhere (or nothing at all) on a models.json provider = this endpoint
		// needs no credential; auth.json still wins when the user did store a real key.
		const keyless = fromModelsJson && !isCommand && isKeylessKey(authKey) && isKeylessKey(declared);
		let apiKey = keyless ? KEYLESS_PLACEHOLDER : str(authKey) || declared;

		providers[name] = {
			name,
			baseUrl: providerBaseUrl || str([...byId.values()].find((m) => m.baseUrl)?.baseUrl),
			api: str(c.api),
			models: [...byId.values()], // every entry carries a cost object (zeroed when absent) and an api (model > provider)
			apiKey,          // server-side only — never serialized to a client
			keyless,
			authShape,       // "key" | "oauth" | null — drives the picker's "why hidden" text
			origin: fromModelsJson ? "models.json" : (store?.[name]?.models || []).length ? "models-store" : "builtin-catalog",
		};
	}
	const out = Object.keys(providers).sort((a, b) => a.localeCompare(b));
	return { providers, names: out };
}

/** Can the web UI actually RUN this provider right now? `apiKey` is the resolved
 *  credential (auth.json string/`.key` → models.json literal/$ENV → keyless placeholder),
 *  so an empty one means every request would die with “No API key for provider”.
 *  USER REPORT 2026-10-28: the picker listed openai / github-copilot / google — three
 *  providers that only exist in pi's discovery CACHE or the builtin catalog — while the
 *  user had added NOTHING but nvidia. Offering a model you cannot run is worse than
 *  offering none, so the picker is filtered to usable providers. */
export function providerUsable(p) {
	return !!p?.apiKey;
}

/** Why a provider is not offered (for the picker's honest footer). */
export function unusableReason(p) {
	const auth = p?.authShape;
	if (auth === "oauth") return "OAuth credential only — the web UI needs a plain API key";
	if (p?.origin === "builtin-catalog") return "built-in catalog entry — no key configured";
	if (p?.origin === "models-store") return "cached discovery entry — no key configured";
	return "no key configured";
}

/** The providers that are NOT offered, with a reason (never silently dropped). */
export function unavailableProviders(providerMap) {
	return Object.values(providerMap || {})
		.filter((p) => !providerUsable(p))
		.map((p) => ({ name: p.name, reason: unusableReason(p), models: (p.models || []).length }));
}

/** Client-safe projection: models + baseUrl, NEVER a credential.
 *  `onlyUsable` (the picker's view) drops every provider the UI cannot run — see
 *  providerUsable(). The hub keeps the FULL map (a session transcript may still name a
 *  model from a provider whose key was removed, and that must resolve, not crash). */
export function clientProviders(providerMap, { onlyUsable = false } = {}) {
	return Object.values(providerMap || {})
		.filter((p) => !onlyUsable || providerUsable(p))
		.map((p) => ({
			name: p.name,
			baseUrl: p.baseUrl,
			origin: p.origin,
			keyless: p.keyless || undefined,
			models: (() => {
				// Discovery + builtin + models-store can expose the same model more than once
				// (aliases with the same display name, whitespace/case variants). The picker must
				// show each model once; the hub still retains the full catalog for resolution.
				const seen = new Set();
				return (p.models || []).filter((m) => {
					const id = String(m.id || "").trim().toLowerCase();
					const name = String(m.name || m.id || "").trim().toLowerCase().replace(/\s+/g, " ");
					if (seen.has(id) || (name && seen.has(`name:${name}`))) return false;
					seen.add(id); if (name) seen.add(`name:${name}`);
					return true;
				}).map((m) => {
					const copy = { ...m };
					delete copy.apiKey;
					delete copy.api_key;
					return copy;
				});
			})(),
		}));
}

/** The `getAuth()`-shaped map the agent hub/tools consume: provider → key string.
 *  Keeps auth.json semantics (`string | {key}`) while adding models.json keys and the
 *  keyless placeholder, so a server-side run resolves exactly what the picker shows.
 *  A REAL auth.json key always wins (also when the caller passes an auth.json the
 *  catalog was not built from — the two are read at different moments). */
export function resolvedKeys(providerMap, auth = {}) {
	const out = {};
	for (const [p, e] of Object.entries(auth || {})) {
		const k = typeof e === "string" ? e : e?.key;
		if (k) out[p] = k;
	}
	for (const p of Object.values(providerMap || {})) {
		if (!p?.apiKey) continue;
		if (!out[p.name]) out[p.name] = p.apiKey;
	}
	return out;
}
