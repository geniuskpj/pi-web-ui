// server-stop.test.mjs — non-Ctrl+C shutdown: secure HTTP API + stop.mjs CLI.
// Uses only scratch servers/temp data dirs. The force test deliberately presents a bad
// token so graceful shutdown is refused, then verifies a REAL taskkill of that scratch PID.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, startScratchServer } from "./_scratch-server.mjs";
import { parseServerInfo, readServerInfo, serverInfoPath } from "../lib/server-info.mjs";
import { assertProcessMatchesServer } from "../stop.mjs";

let passed = 0, failed = 0;
const check = (name, ok, extra = "") => {
	if (ok) { passed++; console.log(`  ✓ ${name}${extra ? " — " + extra : ""}`); }
	else { failed++; console.error(`  ✗ ${name}${extra ? " — " + extra : ""}`); }
};
const throws = (fn) => { try { fn(); return false; } catch { return true; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitExit(proc, timeoutMs = 20_000) {
	if (proc.exitCode !== null || proc.signalCode) return { code: proc.exitCode, signal: proc.signalCode };
	return await new Promise((resolve) => {
		const timer = setTimeout(() => resolve({ code: "TIMEOUT", signal: null }), timeoutMs);
		proc.once("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
	});
}

async function runStop(port, dataDir, { force = false, token = null, timeoutMs = 35_000 } = {}) {
	const args = [path.join(ROOT, "stop.mjs"), "--port", String(port), "--data-dir", dataDir];
	if (force) args.push("--force");
	const env = { ...process.env };
	if (token === null) delete env.PI_WEB_TOKEN; else env.PI_WEB_TOKEN = token;
	const proc = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
	let out = "";
	proc.stdout.on("data", (d) => { out += d; });
	proc.stderr.on("data", (d) => { out += d; });
	const exit = await waitExit(proc, timeoutMs);
	return { exit, out };
}

async function postShutdown(srv, { token = null, origin = null } = {}) {
	const headers = {};
	if (token !== null) headers["x-pi-web-token"] = token;
	if (origin) headers.origin = origin;
	const res = await fetch(srv.url("/api/server/shutdown"), { method: "POST", headers });
	return { status: res.status, body: await res.json().catch(() => null) };
}

const servers = [];
async function boot() {
	const srv = await startScratchServer();
	servers.push(srv);
	return srv;
}

try {
	// --- 1. API security + complete response + graceful cleanup -----------------
	const srv = await boot();
	const infoFile = serverInfoPath(srv.dataDir, srv.port);
	const info = readServerInfo(infoFile, { port: srv.port });
	check("PID file identifies the actual listener", info.pid === srv.proc.pid && info.port === srv.port && !!info.bootId);
	check("PID parser rejects a different port", throws(() => parseServerInfo(info, { port: srv.port + 1 })));
	check("boot log prints actionable stop/log lines", srv.log().includes("[pi-web] stop:") && srv.log().includes("[pi-web] log:") && srv.log().includes(`pid:       ${srv.proc.pid}`));
	check("boot stop command preserves custom port + data dir", srv.log().includes(`--port ${srv.port}`) && srv.log().includes(`--data-dir ${JSON.stringify(srv.dataDir)}`));
	const binaryInfo = { ...info, execPath: path.resolve("pi-web-ui.exe"), script: path.resolve("pi-web-ui.exe") };
	check("PID parser accepts a standalone pi-web executable", parseServerInfo(binaryInfo).script === binaryInfo.script);
	check("PID parser still rejects an unrelated script", throws(() => parseServerInfo({ ...info, script: path.resolve("other.js") })));

	const noToken = await postShutdown(srv);
	const badToken = await postShutdown(srv, { token: "definitely-wrong" });
	const badOrigin = await postShutdown(srv, { token: srv.token, origin: "http://attacker.invalid" });
	const get = await fetch(srv.url("/api/server/shutdown"));
	check("missing/wrong tokens and bad Origin cannot shut down", noToken.status === 401 && badToken.status === 401 && badOrigin.status === 403,
		`missing=${noToken.status} wrong=${badToken.status} origin=${badOrigin.status}`);
	check("GET is not a shutdown method and server remains healthy", get.status !== 202 && (await fetch(srv.url("/api/health"))).ok);

	const accepted = await postShutdown(srv, { token: srv.token });
	check("authorized POST returns a complete 202 + identity", accepted.status === 202 && accepted.body?.accepted === true && accepted.body?.pid === srv.proc.pid && accepted.body?.bootId === info.bootId,
		JSON.stringify(accepted));
	const apiExit = await waitExit(srv.proc);
	check("HTTP shutdown exits gracefully with code 0", apiExit.code === 0, JSON.stringify(apiExit));
	check("graceful shutdown removes only its PID file", !fs.existsSync(infoFile));
	check("shutdown log names trigger and every cleanup stage", /HTTP \/api\/server\/shutdown/.test(srv.log()) && /listener \+ connections closed/.test(srv.log()) && /session worker terminated/.test(srv.log()) && /complete in \d+ms — bye/.test(srv.log()));

	// Pure forced-kill ownership checks (the integration force path is exercised below).
	const actual = { name: "node.exe", executablePath: info.execPath, commandLine: `"${info.execPath}" "${info.script}"`, createdUtc: info.startedAt };
	check("process ownership accepts the matching node/server/PID time", !!assertProcessMatchesServer(info, actual));
	check("ownership rejects another executable", throws(() => assertProcessMatchesServer(info, { ...actual, name: "other.exe" })));
	check("ownership rejects a non-server command line", throws(() => assertProcessMatchesServer(info, { ...actual, commandLine: "node other.js" })));
	check("ownership rejects a reused/stale PID creation time", throws(() => assertProcessMatchesServer(info, { ...actual, createdUtc: new Date(Date.parse(info.startedAt) - 3600000).toISOString() })));

	// --- 2. `npm run stop` equivalent: graceful CLI ------------------------------
	const cli = await boot();
	const cliInfo = serverInfoPath(cli.dataDir, cli.port);
	const stopped = await runStop(cli.port, cli.dataDir);
	const cliExit = await waitExit(cli.proc);
	check("stop.mjs graceful path succeeds", stopped.exit.code === 0 && cliExit.code === 0, `${stopped.out.trim()} | server=${JSON.stringify(cliExit)}`);
	check("graceful CLI never uses taskkill", stopped.out.includes("stopped gracefully") && !stopped.out.includes("taskkill /T /F…"), stopped.out.trim());
	check("CLI graceful path removes the PID file", !fs.existsSync(cliInfo));

	// --- 3. explicit force: bad token -> ownership checks -> real taskkill -------
	const forced = await boot();
	const forcedInfo = serverInfoPath(forced.dataDir, forced.port);
	const forcedStop = await runStop(forced.port, forced.dataDir, { force: true, token: "wrong-on-purpose" });
	const forcedExit = await waitExit(forced.proc);
	check("verified --force stops the scratch process tree", forcedStop.exit.code === 0 && forcedExit.code !== "TIMEOUT",
		`${forcedStop.out.trim()} | server=${JSON.stringify(forcedExit)}`);
	check("force path logs verification and forced result", forcedStop.out.includes("verifying pid") && forcedStop.out.includes("stopped forcibly"), forcedStop.out.trim());
	check("force path removes the now-stale PID file", !fs.existsSync(forcedInfo));

	// --- 4. malformed ownership records fail closed ------------------------------
	const badDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-stop-bad-"));
	const badPort = 64000 + Math.floor(Math.random() * 1000);
	fs.writeFileSync(serverInfoPath(badDir, badPort), "{not-json");
	const bad = await runStop(badPort, badDir, { force: true, timeoutMs: 10_000 });
	check("malformed PID file cannot trigger a forced kill", bad.exit.code === 1 && bad.out.includes("no valid per-port PID file"), bad.out.trim());
} finally {
	for (const srv of servers.reverse()) {
		try { await srv.stop(); } catch { /* already stopped */ }
	}
}

console.log(`\n[server-stop] ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
