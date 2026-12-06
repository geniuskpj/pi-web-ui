// tolerant-json-log.test.mjs — catalog refreshes must not repeat the same JSONC diagnostic.
import fs from "node:fs";
import path from "node:path";
import { startScratchServer } from "./_scratch-server.mjs";

let passed = 0, failed = 0;
const check = (name, ok, extra = "") => {
	if (ok) { passed++; console.log(`  ✓ ${name}${extra ? " — " + extra : ""}`); }
	else { failed++; console.error(`  ✗ ${name}${extra ? " — " + extra : ""}`); }
};
const count = (text, needle) => text.split(needle).length - 1;
const scratchPi = fs.mkdtempSync(path.join(process.env.TEMP || "/tmp", "pi-web-jsonc-pi-"));
const modelsFile = path.join(scratchPi, "models.json");
const jsoncA = `{\n  // local providers\n  "providers": {},\n}\n`;
const jsoncB = `{\n  /* a different invalid JSON version */\n  "providers": {},\n}\n`;
const valid = `{ "providers": {} }\n`;
fs.writeFileSync(modelsFile, jsoncA);

const srv = await startScratchServer({ env: { PI_DIR: scratchPi } });
async function config() {
	const r = await fetch(srv.url("/api/pi/config"), { headers: { "x-pi-web-token": srv.token } });
	if (!r.ok) throw new Error(`config failed: ${r.status}`);
	await r.json();
}
const warnings = () => count(srv.log(), "models.json needed a tolerant parse");
const errors = () => count(srv.log(), "models.json is not parsable JSON");

try {
	await config();
	await config();
	await config();
	check("unchanged JSONC warns once across boot + repeated config refreshes", warnings() === 1, `warnings=${warnings()}`);

	fs.writeFileSync(modelsFile, jsoncB);
	await config();
	check("a changed JSONC version produces one new warning", warnings() === 2, `warnings=${warnings()}`);
	await config();
	check("the changed version is also deduped", warnings() === 2, `warnings=${warnings()}`);

	fs.writeFileSync(modelsFile, "{\n");
	await config();
	await config();
	check("an unrecoverable parse error is deduped too", errors() === 1, `errors=${errors()}`);

	fs.writeFileSync(modelsFile, valid);
	await config();
	fs.writeFileSync(modelsFile, jsoncA);
	await config();
	check("a valid parse rearms the warning for a later regression", warnings() === 3 && errors() === 1, `warnings=${warnings()} errors=${errors()}`);
} finally {
	try {
		await fetch(srv.url("/api/server/shutdown"), { method: "POST", headers: { "x-pi-web-token": srv.token } });
	} catch { /* fallback below */ }
	try { await srv.stop(); } catch { /* already stopped */ }
}

console.log(`\n[tolerant-json-log] ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
