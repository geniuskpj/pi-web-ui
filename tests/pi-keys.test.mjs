// pi-keys.test.mjs — Settings-typed provider keys must reach the SERVER catalog
// (user report 2026-12-06: a Google key typed in Settings was browser-only, so google's
// models never appeared in the picker). POST /api/pi/key-set|key-remove mutate .pi/auth.json
// (always token-required), refresh the catalog, and never echo the key.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startScratchServer } from "./_scratch-server.mjs";

let passed = 0, failed = 0;
const check = (name, ok, extra = "") => {
	if (ok) { passed++; console.log(`  ✓ ${name}${extra ? " — " + extra : ""}`); }
	else { failed++; console.error(`  ✗ ${name}${extra ? " — " + extra : ""}`); }
};

const piDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-keys-pi-"));
fs.writeFileSync(path.join(piDir, "models.json"), `{ "providers": {} }\n`); // JSONC-tolerant path too
const srv = await startScratchServer({ env: { PI_DIR: piDir, PI_WEB_MODEL_DISCOVERY_MS: "60000" } });
const H = { "x-pi-web-token": srv.token, "content-type": "application/json" };
const get = async (p) => (await fetch(srv.url(p))).json();
const post = async (p, body, headers = H) => {
	const r = await fetch(srv.url(p), { method: "POST", headers, body: body ? JSON.stringify(body) : undefined });
	return { status: r.status, body: await r.json().catch(() => null) };
};

try {
	const before = await get("/api/pi/config");
	check("google is absent from the usable picker before a key exists", !before.providers.some((p) => p.name === "google"));

	const noToken = await post("/api/pi/key-set", { provider: "google", key: "test-key" }, { "content-type": "application/json" });
	check("key-set without token is rejected", noToken.status === 401, `status=${noToken.status}`);
	const badName = await post("/api/pi/key-set", { provider: "../evil", key: "x" });
	check("key-set rejects invalid provider names", badName.status === 400, `status=${badName.status}`);
	const emptyKey = await post("/api/pi/key-set", { provider: "google", key: "" });
	check("key-set rejects an empty key", emptyKey.status === 400, `status=${emptyKey.status}`);

	const set = await post("/api/pi/key-set", { provider: "google", key: "AIza-test-key-123" });
	check("key-set succeeds with token", set.status === 200 && set.body?.ok === true && set.body?.provider === "google", JSON.stringify(set.body));
	check("key-set never echoes the key", !JSON.stringify(set.body).includes("AIza-test-key-123"));
	const auth = JSON.parse(fs.readFileSync(path.join(piDir, "auth.json"), "utf8"));
	check("auth.json contains the google key (string form)", auth.google === "AIza-test-key-123");
	check("server log does not leak the key", !srv.log().includes("AIza-test-key-123"));

	const after = await get("/api/pi/config");
	const google = after.providers.find((p) => p.name === "google");
	check("google now appears in the picker with models", !!google && google.models.length > 0, `models=${google?.models?.length}`);
	check("google models use the OpenAI-compatible endpoint (no real GenAI SDK)", google.models.every((m) => m.api === "openai-completions" && m.baseUrl === "https://generativelanguage.googleapis.com/v1beta/openai"));
	check("google models omit the unsupported `store` field", google.models.every((m) => m.compat?.supportsStore === false));
	check("provider credentials are still not serialized to clients", !JSON.stringify(after).includes("AIza-test-key-123"));
	const postKey = await post("/api/pi/key", { provider: "google" });
	check("POST /api/pi/key resolves the new key server-side", postKey.status === 200 && postKey.body?.key === "AIza-test-key-123");

	// a second provider key must not clobber the first (auth.json preserves other entries)
	await post("/api/pi/key-set", { provider: "nvidia", key: "nvapi-test" });
	const auth2 = JSON.parse(fs.readFileSync(path.join(piDir, "auth.json"), "utf8"));
	check("key-set preserves other providers' keys", auth2.google === "AIza-test-key-123" && auth2.nvidia === "nvapi-test");

	const noTokenRm = await post("/api/pi/key-remove", { provider: "google" }, { "content-type": "application/json" });
	check("key-remove without token is rejected", noTokenRm.status === 401, `status=${noTokenRm.status}`);
	const rm = await post("/api/pi/key-remove", { provider: "google" });
	check("key-remove succeeds with token", rm.status === 200 && rm.body?.removed === true, JSON.stringify(rm.body));
	const afterRm = await get("/api/pi/config");
	check("google leaves the usable picker after key removal", !afterRm.providers.some((p) => p.name === "google"));
	const auth3 = JSON.parse(fs.readFileSync(path.join(piDir, "auth.json"), "utf8"));
	check("auth.json no longer has google but keeps nvidia", !("google" in auth3) && auth3.nvidia === "nvapi-test");
	const rmAgain = await post("/api/pi/key-remove", { provider: "google" });
	check("removing a missing key is an idempotent ok", rmAgain.status === 200 && rmAgain.body?.removed === false);
} finally {
	try { await fetch(srv.url("/api/server/shutdown"), { method: "POST", headers: H }); } catch { /* fallback below */ }
	try { await srv.stop(); } catch { /* already stopped */ }
}

console.log(`\n[pi-keys] ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
