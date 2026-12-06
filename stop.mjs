#!/usr/bin/env node
// stop.mjs — stop THIS pi-web server without depending on console Ctrl+C delivery.
// Default: authenticated, graceful HTTP shutdown. --force still tries HTTP first, then
// verifies the per-port PID record against the LIVE Windows process before taskkill /T /F.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readServerInfo, removeServerInfo, serverInfoPath } from "./lib/server-info.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GRACEFUL_EXIT_WAIT_MS = 20_000;
const PROCESS_CREATE_SKEW_MS = 5 * 60_000;

function usage() {
	return `Usage: node stop.mjs [--port 8787] [--data-dir <dir>] [--force]\n\n` +
		`Default: graceful shutdown through POST /api/server/shutdown.\n` +
		`--force: after graceful shutdown fails, verify the PID and use taskkill /T /F.\n` +
		`The port/data dir default to PORT/PI_WEB_PORT and PI_WEB_DATA_DIR (repo/data).`;
}

export function parseArgs(argv) {
	const out = { force: false, help: false, port: null, dataDir: null };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--") continue;
		if (a === "--force") out.force = true;
		else if (a === "--help" || a === "-h") out.help = true;
		else if (a === "--port" || a === "--data-dir") {
			const value = argv[++i];
			if (!value) throw new Error(`${a} needs a value`);
			if (a === "--port") out.port = value; else out.dataDir = value;
		} else if (a.startsWith("--port=")) out.port = a.slice(7);
		else if (a.startsWith("--data-dir=")) out.dataDir = a.slice(11);
		else throw new Error(`unknown argument: ${a}`);
	}
	return out;
}

function runFile(file, args, { timeout = 8000 } = {}) {
	return new Promise((resolve, reject) => {
		execFile(file, args, {
			shell: false, windowsHide: true, timeout, encoding: "utf8", maxBuffer: 1024 * 1024,
		}, (error, stdout, stderr) => {
			if (error) {
				error.stdout = stdout;
				error.stderr = stderr;
				reject(error);
			} else resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
		});
	});
}

async function fetchJson(url, { method = "GET", token = "", timeoutMs = 2500 } = {}) {
	const headers = token ? { "x-pi-web-token": token } : {};
	const res = await fetch(url, { method, headers, signal: AbortSignal.timeout(timeoutMs) });
	const text = await res.text();
	let body = null;
	try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 300) }; }
	return { status: res.status, body };
}

function processAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid < 1) return false;
	try { process.kill(pid, 0); return true; }
	catch (err) { return err?.code === "EPERM"; }
}

async function waitForExit(pid, timeoutMs = GRACEFUL_EXIT_WAIT_MS) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!processAlive(pid)) return true;
		await sleep(200);
	}
	return !processAlive(pid);
}

/** Final guard before a forced kill. `actual` is normalized by inspectWindowsProcess(). */
export function assertProcessMatchesServer(info, actual, now = Date.now()) {
	if (!actual || String(actual.name || "").toLowerCase() !== "node.exe") {
		throw new Error(`PID ${info.pid} is not node.exe`);
	}
	if (!actual.executablePath || path.resolve(actual.executablePath).toLowerCase() !== path.resolve(info.execPath).toLowerCase()) {
		throw new Error(`PID ${info.pid} uses a different node executable`);
	}
	const commandLine = String(actual.commandLine || "");
	if (!/(?:^|[\s"'\\/])server\.mjs(?=$|[\s"'])/i.test(commandLine)) {
		throw new Error(`PID ${info.pid} command line does not run server.mjs`);
	}
	const created = Date.parse(actual.createdUtc);
	const started = Date.parse(info.startedAt);
	if (!Number.isFinite(created) || Math.abs(started - created) > PROCESS_CREATE_SKEW_MS) {
		throw new Error(`PID ${info.pid} creation time does not match the server record (stale/reused PID?)`);
	}
	return true;
}

async function inspectWindowsProcess(pid) {
	if (process.platform !== "win32") throw new Error("--force process verification is currently supported on Windows only");
	const root = process.env.SystemRoot || "C:\\Windows";
	const powershell = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	// pid is a validated integer, never arbitrary command text. Convert only the fields we need;
	// CreationDate is normalized in PowerShell so JSON date representations cannot vary.
	const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
		`if ($null -eq $p) { exit 3 }; ` +
		`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ` +
		`[pscustomobject]@{ Name = $p.Name; ExecutablePath = $p.ExecutablePath; CommandLine = $p.CommandLine; ` +
		`CreatedUtc = $p.CreationDate.ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress`;
	const { stdout } = await runFile(powershell, ["-NoProfile", "-NonInteractive", "-Command", script]);
	const p = JSON.parse(stdout);
	return { name: p.Name, executablePath: p.ExecutablePath, commandLine: p.CommandLine, createdUtc: p.CreatedUtc };
}

async function forceKillVerified(info) {
	const actual = await inspectWindowsProcess(info.pid);
	assertProcessMatchesServer(info, actual);
	const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
	try {
		await runFile(taskkill, ["/PID", String(info.pid), "/T", "/F"], { timeout: 10_000 });
	} catch (err) {
		// A concurrent graceful exit is success, not a reason to report a failed force.
		if (!processAlive(info.pid)) return;
		throw new Error(`taskkill failed: ${err?.message || err} ${String(err?.stderr || err?.stdout || "").trim()}`.trim());
	}
	if (!(await waitForExit(info.pid, 5000))) throw new Error(`taskkill returned but PID ${info.pid} is still alive`);
}

export async function main(argv = process.argv.slice(2)) {
	const args = parseArgs(argv);
	if (args.help) { console.log(usage()); return 0; }
	const port = Number(args.port ?? process.env.PORT ?? process.env.PI_WEB_PORT ?? 8787);
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid port: ${args.port}`);
	const dataDir = path.resolve(args.dataDir || process.env.PI_WEB_DATA_DIR || path.join(ROOT, "data"));
	const infoFile = serverInfoPath(dataDir, port);
	const base = `http://127.0.0.1:${port}`;
	let info = null, infoError = null;
	try { info = readServerInfo(infoFile, { port }); }
	catch (err) { if (err?.code !== "ENOENT") infoError = String(err?.message || err); }
	if (infoError) console.warn(`[stop] PID file ignored: ${infoError}`);

	let health = null;
	try {
		const h = await fetchJson(`${base}/api/health`, { timeoutMs: 1500 });
		if (h.status === 200 && h.body?.ok && typeof h.body.bootId === "string") health = h.body;
	} catch { /* not listening / hung — the PID record may still identify a server */ }
	let mismatchedPidFile = false;
	if (health && info && health.bootId !== info.bootId) {
		mismatchedPidFile = true;
		console.warn(`[stop] PID file is stale: live boot ${health.bootId} != file boot ${info.bootId}; forced kill is forbidden`);
	}

	let response = null, requestError = null;
	if (health || info) {
		try {
			const token = String(process.env.PI_WEB_TOKEN || fs.readFileSync(path.join(dataDir, "auth-token.txt"), "utf8").trim());
			if (!token) throw new Error("empty API token");
			response = await fetchJson(`${base}/api/server/shutdown`, { method: "POST", token, timeoutMs: 2500 });
		} catch (err) { requestError = String(err?.message || err); }
	}

	if (response?.status === 202) {
		const pid = Number(response.body?.pid);
		const bootId = String(response.body?.bootId || "unknown");
		if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("shutdown response did not include a valid server PID");
		if (health && response.body?.bootId !== health.bootId) throw new Error("shutdown response boot id changed unexpectedly");
		console.log(`[stop] graceful shutdown accepted: pid ${pid}, boot ${bootId}; waiting for exit…`);
		if (await waitForExit(pid)) {
			console.log(`[stop] server stopped gracefully (pid ${pid})`);
			return 0;
		}
		if (!args.force) {
			console.error(`[stop] server is still alive after ${GRACEFUL_EXIT_WAIT_MS / 1000}s; inspect the server log or rerun with --force`);
			return 1;
		}
		console.warn("[stop] graceful cleanup did not exit; entering verified force fallback");
	} else {
		const status = response ? `HTTP ${response.status}` : (requestError || "no shutdown response");
		if (info && !processAlive(info.pid) && !health) {
			try { removeServerInfo(infoFile, info); } catch { /* leave an unreadable file for diagnosis */ }
			console.log(`[stop] server on port ${port} is not running (removed stale PID file)`);
			return 0;
		}
		if (!health && !info && !infoError) {
			console.log(`[stop] no pi-web server found on port ${port}`);
			return 0;
		}
		if (!args.force) {
			const retryArgs = [
				"--force", port === 8787 ? "" : `--port ${port}`,
				dataDir === path.join(ROOT, "data") ? "" : `--data-dir ${JSON.stringify(dataDir)}`,
			].filter(Boolean).join(" ");
			console.error(`[stop] graceful shutdown failed: ${status}`);
			console.error(`[stop] inspect ${path.join(dataDir, "logs")} or run: npm run stop -- ${retryArgs}`);
			return 1;
		}
		console.warn(`[stop] graceful shutdown unavailable (${status}); entering verified force fallback`);
	}

	if (!info) throw new Error("no valid per-port PID file; refusing to guess a node process");
	if (mismatchedPidFile) throw new Error("live boot id does not match the PID file; refusing forced kill");
	if (!processAlive(info.pid)) {
		try { removeServerInfo(infoFile, info); } catch { /* best effort */ }
		console.log(`[stop] server pid ${info.pid} is already gone`);
		return 0;
	}
	console.warn(`[stop] verifying pid ${info.pid} before taskkill /T /F…`);
	await forceKillVerified(info);
	try { removeServerInfo(infoFile, info); }
	catch (err) { console.warn(`[stop] PID file cleanup failed after force: ${err?.message || err}`); }
	console.log(`[stop] server process tree stopped forcibly (pid ${info.pid})`);
	return 0;
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
	try { process.exitCode = await main(); }
	catch (err) {
		console.error(`[stop] ${String(err?.message || err)}`);
		console.error("[stop] no process was killed unless all ownership checks passed");
		process.exitCode = 1;
	}
}
