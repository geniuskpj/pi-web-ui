// _scratch-server.mjs — shared helper for tests: boots a REAL server.mjs on a
// free port with a TEMP data dir (never touches the user's data/) and an
// isolated workspace (PI_WS). Resolves once /api/health responds AND the
// scratch token exists — the health probe alone cannot tell OUR server from
// a stranger already bound to the port (health answered by that server, then
// auth-token.txt is missing → the old ENOENT flake on loaded CI runners).
// Terminal pty provisioning is disabled (PI_WEB_TERM_BRIDGE=pipes) so tests
// never hit the network for script.exe.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "..");

/** Ask the OS for a free port (avoids the random-range collision that made CI flake). */
function freePort() {
	return new Promise((resolve, reject) => {
		const probe = net.createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address();
			probe.close(() => resolve(port));
		});
	});
}

/** `env` adds/overrides server env vars for this instance (e.g. { PI_WEB_WS_DEFLATE: "off" }
 *  in tests/ws-deflate.test.mjs) — everything else stays the shared hermetic baseline.
 *  Without an explicit `port`, one is allocated by the OS; on any boot failure the
 *  helper retries with a freshly allocated port (a stale/foreign listener on the
 *  candidate port produces exactly the missing-auth-token signature this guards against). */
export async function startScratchServer({ port, workspaceDir, env = {} } = {}) {
	for (let attempt = 0; ; attempt++) {
		const candidate = port ?? await freePort();
		try {
			return await bootScratchServer({ port: candidate, workspaceDir, env });
		} catch (err) {
			if (port != null || attempt >= 2) throw err;
		}
	}
}

async function bootScratchServer({ port, workspaceDir, env }) {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-"));
	const wsDir = workspaceDir || fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-ws-"));
	const proc = spawn(process.execPath, [path.join(ROOT, "server.mjs")], {
		env: {
			...process.env,
			PORT: String(port),
			PI_WEB_PORT: String(port),
			PI_WEB_DATA_DIR: dataDir,
			PI_WS: wsDir,
			PI_WEB_TERM_BRIDGE: "pipes", // no pty provisioning from tests
			...env,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let log = "";
	let exited = null;
	proc.on("exit", (code, signal) => { exited = { code, signal }; });
	proc.stdout.on("data", (d) => (log += d));
	proc.stderr.on("data", (d) => (log += d));
	const fail = (msg) => {
		try { proc.kill(); } catch { /* already gone */ }
		return new Error(`${msg} — log tail:\n${log.slice(-1500)}`);
	};
	const t0 = Date.now();
	for (;;) {
		if (exited) throw fail(`scratch server on :${port} exited before becoming healthy (code ${exited.code} signal ${exited.signal})`);
		if (Date.now() - t0 > 20000) throw fail(`scratch server on :${port} did not start within 20s`);
		try {
			const r = await fetch(`http://127.0.0.1:${port}/api/health`);
			if (r.ok) break;
		} catch { /* not up yet */ }
		await new Promise((r) => setTimeout(r, 200));
	}
	let token = "";
	try {
		token = fs.readFileSync(path.join(dataDir, "auth-token.txt"), "utf8").trim();
	} catch (cause) {
		// Health answered but the token file is missing: this server is not ours
		// (a foreign/leftover listener holds the port) or it died between boot and now.
		throw fail(`scratch server on :${port} answered /api/health but auth-token.txt is missing (wrong server on this port?)`);
	}
	return {
		port,
		token,
		proc,
		dataDir,
		wsDir,
		log: () => log,
		url: (p = "/") => `http://127.0.0.1:${port}${p}`,
		async stop() {
			if (proc.exitCode !== null || proc.signalCode !== null) return;
			try { proc.kill(); } catch { /* already gone */ }
			for (let i = 0; i < 40 && proc.exitCode === null && proc.signalCode === null; i++) {
				await new Promise((r) => setTimeout(r, 50));
			}
		},
	};
}

/** POST /api/exec/tool with the scratch token. Returns the parsed body. */
export async function execTool(srv, params, tool = "edit") {
	const r = await fetch(`${srv.url("/api/exec/tool")}`, {
		method: "POST",
		headers: { "x-pi-web-token": srv.token, "Content-Type": "application/json" },
		body: JSON.stringify({ tool, params }),
	});
	return r.json();
}
