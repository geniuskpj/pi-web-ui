// provider-discovery-refresh.test.mjs — real server discovery loop must not erase models.
// A local mock /v1/models changes from full -> HTTP 500 -> shorter -> empty. No external API.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startScratchServer } from "./_scratch-server.mjs";

let passed = 0, failed = 0;
const check = (name, ok, extra = "") => {
	if (ok) { passed++; console.log(`  ✓ ${name}${extra ? " — " + extra : ""}`); }
	else { failed++; console.error(`  ✗ ${name}${extra ? " — " + extra : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let mode = "full";
const mock = http.createServer((req, res) => {
	if (req.url !== "/v1/models") { res.writeHead(404).end(); return; }
	if (mode === "error") { res.writeHead(500, { "content-type": "application/json" }); res.end(`{"error":"temporary"}`); return; }
	const data = mode === "full" ? ["base", "a", "b"] : mode === "shorter" ? ["b", "c"] : [];
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify({ data: data.map((id) => ({ id })) }));
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const mockPort = mock.address().port;
const piDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-discovery-pi-"));
fs.writeFileSync(path.join(piDir, "models.json"), JSON.stringify({
	providers: {
		mock: {
			baseUrl: `http://127.0.0.1:${mockPort}/v1`,
			api: "openai-completions",
			apiKey: "test-key",
			models: [{ id: "base", name: "Base", api: "openai-completions" }],
		},
	},
}));
const srv = await startScratchServer({ env: { PI_DIR: piDir, PI_WEB_MODEL_DISCOVERY_MS: "150" } });
async function config() {
	const r = await fetch(srv.url("/api/pi/config"), { headers: { "x-pi-web-token": srv.token } });
	if (!r.ok) throw new Error(`config HTTP ${r.status}`);
	return await r.json();
}
async function waitFor(predicate, timeoutMs = 10000) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		last = await config();
		if (predicate(last)) return last;
		await sleep(60);
	}
	throw new Error(`condition not met; last config: ${JSON.stringify(last)}`);
}
const ids = (cfg) => cfg.providers.find((p) => p.name === "mock")?.models.map((m) => m.id).sort() || [];
const discovery = (cfg) => cfg.discovery?.find((d) => d.provider === "mock");

try {
	const full = await waitFor((c) => ids(c).join(",") === "a,b,base" && discovery(c)?.live === 3);
	check("initial discovery adds the provider's new models", ids(full).join(",") === "a,b,base" && discovery(full).found === 3 && discovery(full).added === 2);
	check("discovery metadata never exposes the credential", !JSON.stringify(full.discovery).includes("test-key"));

	mode = "error";
	const failed = await waitFor((c) => discovery(c)?.stale === true && discovery(c)?.error === "HTTP 500");
	check("HTTP 500 keeps every previously discovered model", ids(failed).join(",") === "a,b,base");
	const failedAt = discovery(failed).at;
	await sleep(400);
	const failedLater = await config();
	check("repeated failures preserve last-good time and expose live=0/stale", discovery(failedLater).at === failedAt && discovery(failedLater).live === 0 && discovery(failedLater).stale === true);

	mode = "shorter";
	const shorter = await waitFor((c) => discovery(c)?.live === 2 && !discovery(c)?.stale && ids(c).includes("c"));
	check("a shorter successful response unions old + new ids", ids(shorter).join(",") === "a,b,base,c");
	check("known count and live count remain distinct", discovery(shorter).found === 4 && discovery(shorter).live === 2 && discovery(shorter).added === 3,
		JSON.stringify(discovery(shorter)));

	mode = "empty";
	const empty = await waitFor((c) => discovery(c)?.stale === true && discovery(c)?.error === "empty list");
	check("an empty 200 response also preserves the last-known-good picker", ids(empty).join(",") === "a,b,base,c");
	for (let i = 0; i < 3; i++) await config();
	check("subsequent config/turn-style refreshes do not erase the models", ids(await config()).join(",") === "a,b,base,c");
} finally {
	try { await fetch(srv.url("/api/server/shutdown"), { method: "POST", headers: { "x-pi-web-token": srv.token } }); } catch { /* fallback below */ }
	try { await srv.stop(); } catch { /* already stopped */ }
	try { mock.closeAllConnections?.(); } catch { /* old node */ }
	await new Promise((resolve) => mock.close(resolve));
}

console.log(`\n[provider-discovery-refresh] ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
