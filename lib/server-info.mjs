// server-info.mjs — per-port ownership record used by server.mjs and stop.mjs.
// The file is an ownership HINT for graceful HTTP shutdown; forced termination additionally
// verifies the live process image, command line and creation time (see stop.mjs).
import fs from "node:fs";
import path from "node:path";

const KIND = "pi-web-ui-server";
const VERSION = 1;
const MAX_INFO_BYTES = 16 * 1024;
const SERVER_SCRIPT_NAMES = new Set(["server.mjs", "pi-web-ui", "pi-web-ui.exe", "pi-web-ui-gui", "pi-web-ui-gui.exe"]);

export function serverInfoPath(dataDir, port) {
	const n = Number(port);
	if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`invalid server port: ${port}`);
	return path.join(path.resolve(dataDir), `server-${n}.json`);
}

export function parseServerInfo(value, { port = null } = {}) {
	const info = typeof value === "string" ? JSON.parse(value) : value;
	if (!info || typeof info !== "object" || Array.isArray(info)) throw new Error("server info must be a JSON object");
	if (info.kind !== KIND || info.version !== VERSION) throw new Error("not a pi-web-ui server info file");
	if (!Number.isSafeInteger(info.pid) || info.pid < 1 || info.pid > 0xffffffff) throw new Error("invalid server PID");
	if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535) throw new Error("invalid server port in info file");
	if (port !== null && info.port !== Number(port)) throw new Error(`server info is for port ${info.port}, not ${port}`);
	if (typeof info.bootId !== "string" || info.bootId.length > 100 || !/^[a-z0-9]+-[a-z0-9]+$/.test(info.bootId)) {
		throw new Error("invalid server boot id");
	}
	if (typeof info.startedAt !== "string" || info.startedAt.length > 40 || !Number.isFinite(Date.parse(info.startedAt))) {
		throw new Error("invalid server start time");
	}
	for (const key of ["execPath", "script", "cwd"]) {
		if (typeof info[key] !== "string" || info[key].length > 4096 || !path.isAbsolute(info[key])) {
			throw new Error(`invalid server ${key}`);
		}
	}
	if (!SERVER_SCRIPT_NAMES.has(path.basename(info.script).toLowerCase())) throw new Error("server info script is not server.mjs or a pi-web executable");
	return {
		kind: KIND,
		version: VERSION,
		pid: info.pid,
		port: info.port,
		bootId: info.bootId,
		startedAt: new Date(info.startedAt).toISOString(),
		execPath: path.resolve(info.execPath),
		script: path.resolve(info.script),
		cwd: path.resolve(info.cwd),
	};
}

export function readServerInfo(file, options = {}) {
	const st = fs.lstatSync(file);
	if (!st.isFile() || st.isSymbolicLink()) throw new Error("server info is not a regular file");
	if (st.size > MAX_INFO_BYTES) throw new Error("server info file is too large");
	return parseServerInfo(fs.readFileSync(file, "utf8"), options);
}

/** Atomic publish: no half-written PID file for stop.mjs or a concurrent reboot. */
export function writeServerInfo(file, value) {
	const info = parseServerInfo(value);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify(info) + "\n", { flag: "wx", mode: 0o600 });
		fs.renameSync(tmp, file);
	} finally {
		try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* already published */ }
	}
	return info;
}

/** Remove only OUR record — never delete a newer server's file during late cleanup. */
export function removeServerInfo(file, { pid, bootId }) {
	try {
		const current = readServerInfo(file);
		if (current.pid !== pid || current.bootId !== bootId) return false;
		fs.unlinkSync(file);
		return true;
	} catch (err) {
		if (err?.code === "ENOENT") return false;
		throw err;
	}
}
