#!/usr/bin/env node
/**
 * server.mjs — local server for the pi web UI (Hono + ws + worker store).
 *
 * Endpoints:
 *   GET  /                          static frontend (public/)
 *   GET  /api/health                -> { ok, bootId, piDir }
 *   GET  /api/version               -> { buildId, bootId }
 *   GET  /api/debug/state           -> diagnostics (connections, sessions, uptime)
 *   POST /api/server/shutdown       -> loopback + token; graceful process shutdown
 *   GET  /api/pi/config             -> providers + defaults from pi config
 *   GET  /api/pi/keys               -> all provider keys from auth.json
 *   POST /api/pi/key               -> { provider } -> key from auth.json
 *   GET  /api/sessions              -> session list from worker store
 *   POST /api/agent/session        -> create agent session
 *   GET  /api/agent/session/:id    -> session state
 *   POST /api/agent/prompt         -> send a user prompt
 *   POST /api/agent/abort          -> abort the current run
 *   POST /api/agent/model          -> set model
 *   POST /api/agent/thinking       -> set thinking level
 *   GET  /api/agent/events         -> SSE stream of agent events
 *   ANY  /api/proxy/?url=...       -> CORS proxy (undici-hardened)
 *   WS   /ws/sync                  -> session metadata sync
 *   WS   /ws/agent                 -> live agent events per session
 *
 * Env: PI_DIR, PORT/PI_WEB_PORT, HOST/PI_WEB_HOST, PI_WEB_TOKEN, PI_WEB_DEBUG, PI_WEB_DATA_DIR
 */
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import fs from "node:fs";
import net from "node:net";
import dns from "node:dns";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { WebSocketServer } from "ws";
import { Agent as UndiciAgent, fetch as undiciFetch } from "undici";
import util from "node:util";
import { Agent } from "@earendil-works/pi-agent-core";
// pi-ai 1.4.0: AgentOptions.streamFn is REQUIRED (compat generic dispatcher)
import { streamSimple } from "@earendil-works/pi-ai/compat";
// pi-ai 1.4.0 builtin catalog — the no-.pi fallback for the model list (5.6KB
// aggregation module; the per-provider model data loads alongside it)
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { buildProviderCatalog, clientProviders, resolvedKeys, unavailableProviders } from "./lib/pi-catalog.mjs";
// PROVIDER MODEL DISCOVERY (user request 2026-10-28: "show other model with user selected
// provider … you could get it when server is started"): GET {baseUrl}/models with the
// provider's own key and merge the ids into that provider's list, so the picker shows the
// user's hand-written models PLUS everything the endpoint actually serves.
import { fetchProviderModelIds, mergeDiscoveredModels, updateDiscoveredModels } from "./lib/provider-models.mjs";
import { searchMessages, DEFAULT_LIMIT, MAX_LIMIT } from "./lib/session-search.mjs";
import { rgArgs, parseRgJson } from "./lib/rg-json.mjs";
import { AgentHub } from "./agent-hub.mjs";
import { createTerminalHub } from "./terminal-hub.mjs";
// per-connection stream reduction (plan §2.3): OFF unless the client opts in with
// {type:"setDataReduction"}. Pure module → tests/stream-reduce.test.mjs.
import { createStreamReducer, normalizeReductionConfig, describeReduction } from "./lib/stream-reduce.mjs";
// egress media: the hash validator for GET /api/agent/session/:id/media/:hash
import { isMediaHash } from "./lib/data-reduction.mjs";
// PEERS / subagents (plan-subagents.md): roles from .pi/agents/*.md, a per-session tool list, and the
// bound `subagent` tool. The heavy lifting lives in peer-tools.mjs so it is testable without a server.
import { createPeerIntegration } from "./peer-tools.mjs";
import { DEFAULT_PEER_TOOLS_TEMPLATE } from "./lib/peer-roles.mjs";
// arena as a peer BACKEND (same peer path, different streamFn): the bridge is optional and lazy
import { createArenaBridge } from "./lib/arena-stream.mjs";
import { purgeMediaOlderThan } from "./lib/media-egress.mjs";
import { stripBoilerplate } from "./lib/hp2.mjs";
import { netClassOf } from "./lib/net-class.mjs";
import { planRangeWindow } from "./lib/range-window.mjs";
import { resolveSystemPrompt } from "./lib/system-prompt.mjs";
import { removeServerInfo, serverInfoPath, writeServerInfo } from "./lib/server-info.mjs";
import { imageMimeOf, imageSize, readImageForModel } from "./lib/image-read.mjs";

// Minimal .env loader — optional, no dependency. `.env` next to server.mjs is read BEFORE any
// config below is captured, so a machine without exported env vars can run the app by dropping a
// `.env` file in the repo root (see .env.example). Existing process env ALWAYS wins; values set
// here ARE visible to later child processes spawned via spawn() (they inherit process.env), which
// is intended — it is the same as exporting them.
// A Bun standalone uses its virtual embedded root for public/ and the real
// executable directory for operator-editable files. Node keeps the repo layout.
const IS_BUN_STANDALONE = typeof Bun !== "undefined" && Bun.isStandaloneExecutable === true;
// The GUI uses a Node executable + bundled server, not Bun's executable format.
const IS_PACKAGED_STANDALONE = IS_BUN_STANDALONE || process.env.PI_WEB_PACKAGED === "1";
const __dirname = IS_BUN_STANDALONE ? import.meta.dir : path.dirname(fileURLToPath(import.meta.url));
const EXEC_DIR = IS_BUN_STANDALONE ? path.dirname(process.execPath) : __dirname;

let DOTENV_FILE = null;
function decodeDotEnv(bytes) {
	// Windows Notepad commonly writes UTF-16LE (FF FE) or UTF-8 with a BOM.
	// Accept all three, including UTF-16BE, instead of silently losing settings.
	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le");
	if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
		const swapped = Buffer.from(bytes.subarray(2)); swapped.swap16(); return swapped.toString("utf16le");
	}
	if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.subarray(3).toString("utf8");
	return bytes.toString("utf8").replace(/^\uFEFF/, "");
}
(function loadDotEnv() {
	// PI_WEB_ENV_FILE is an explicit escape hatch (the GUI uses it too). Otherwise
	// a standalone looks beside the executable AND in its launch directory, so a
	// packaged Windows app never depends on the build machine's source path.
	const explicit = String(process.env.PI_WEB_ENV_FILE || "").trim().replace(/^(["'])(.*)\1$/, "$2");
	const candidates = [
		explicit,
		...(IS_BUN_STANDALONE
			? [path.join(EXEC_DIR, ".env"), path.join(process.cwd(), ".env"), path.join(__dirname, ".env")]
			: [path.join(__dirname, ".env"), path.join(process.cwd(), ".env")]),
	].filter(Boolean).map((file) => path.resolve(file));
	let raw;
	for (const file of new Set(candidates)) {
		try { raw = decodeDotEnv(fs.readFileSync(file)); DOTENV_FILE = file; break; } catch { /* try the next location */ }
	}
	if (raw === undefined) return; // no .env — defaults apply
	for (const line of raw.split(/\r?\n/)) {
		const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
		if (!m || m[1].startsWith("#")) continue;
		let v = m[2];
		if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
		if (process.env[m[1]] === undefined) process.env[m[1]] = v;
	}
})();
const PUBLIC = path.join(__dirname, "public");
// PI_DIR defaults to ~/.pi (pi's own convention) so the app runs on any machine without
// setting env vars; set PI_DIR (or .env) to override. Same for PI_WS → parent of PI_DIR.
const PI_DIR = path.resolve(process.env.PI_DIR || path.join(os.homedir(), ".pi"));
// Embedded files are read-only. Standalone data therefore lives under the user's
// pi config dir by default, never in the executable's virtual filesystem.
const DATA_DIR = path.resolve(process.env.PI_WEB_DATA_DIR || (IS_PACKAGED_STANDALONE ? path.join(PI_DIR, "web-data") : path.join(__dirname, "data")));
const PORT = Number(process.env.PORT || process.env.PI_WEB_PORT || 8787);
const HOST = process.env.HOST || process.env.PI_WEB_HOST || "0.0.0.0";
const TOKEN = process.env.PI_WEB_TOKEN || "";
const DEBUG = process.env.PI_WEB_DEBUG === "1" || process.argv.includes("--debug");
const BOOT_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const BUILD_ID = (fs.readdirSync(PUBLIC + "/assets").find((f) => /^app-[A-Z0-9]+\.js$/.test(f)) || "unknown").replace(".js", "");

// --- logging: tee console to <data>/logs/server-YYYYMMDD.log -------------------
// Every console.log/warn/error lands in BOTH the terminal and a daily log file
// (timestamps + level). Low volume (only >=400 API lines + hub/terminal events
// go through console — WS/LLM streams never do), so synchronous appends are
// fine AND crash-safe: the shutdown sequence is on disk even if exit follows.
// Override the directory with PI_WEB_LOG_DIR; a broken log dir falls back to
// console-only (logging must never break the server).
const LOG_DIR = path.resolve(process.env.PI_WEB_LOG_DIR || path.join(DATA_DIR, "logs"));
const origConsole = { log: console.log.bind(console), warn: console.warn.bind(console), error: console.error.bind(console) };
let logFd = null, logDay = "";
const dayStamp = (d = new Date()) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
function logWrite(level, args) {
	try {
		const d = new Date();
		const day = dayStamp(d);
		if (logFd === null || day !== logDay) {
			if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* already closed */ } logFd = null; }
			fs.mkdirSync(LOG_DIR, { recursive: true });
			logFd = fs.openSync(path.join(LOG_DIR, `server-${day}.log`), "a");
			logDay = day;
		}
		const text = args.map((a) => (typeof a === "string" ? a : util.inspect(a, { depth: 4, breakLength: 200 }))).join(" ").replace(/\n/g, "\n    ");
		fs.writeSync(logFd, `${d.toISOString()} [${level}] ${text}\n`);
	} catch { /* console-only fallback */ }
}
console.log = (...a) => { origConsole.log(...a); logWrite("info", a); };
console.warn = (...a) => { origConsole.warn(...a); logWrite("warn", a); };
console.error = (...a) => { origConsole.error(...a); logWrite("error", a); };
function logBootMarker(port = PORT) {
	try {
		fs.mkdirSync(LOG_DIR, { recursive: true });
		fs.appendFileSync(path.join(LOG_DIR, `server-${dayStamp()}.log`), `\n===== pi-web boot ${BOOT_ID} · pid ${process.pid} · node ${process.version} · port ${port} · build ${BUILD_ID} · dir ${DATA_DIR} =====\n`);
	} catch { /* console-only fallback */ }
}

const dlog = (...a) => { if (DEBUG) console.log("[pi-web:debug]", ...a); };

// keep alive through unexpected errors
process.on("uncaughtException", (err) => console.error("[pi-web] uncaught (kept alive):", err?.message || err));
process.on("unhandledRejection", (err) => console.error("[pi-web] unhandled rejection (kept alive):", err));

// --- pi config helpers --------------------------------------------------------
function readJsonSafe(file) {
	try { return JSON.parse(fs.readFileSync(path.join(PI_DIR, file), "utf8")); }
	catch { return null; }
}

/** (thinking-budget fix 2026-12-31) strict-JSON parse for the env override — a typo must be
 *  ignored wholesale, not half-applied. */
function safeJsonParse(text) {
	try { return JSON.parse(String(text || "")); } catch { return null; }
}

/** JSONC-LITE read for the files a USER hand-edits. `models.json` is documented as a
 *  user-authored file, so a trailing comma or a // comment must not take the whole
 *  provider catalog down (a real file in the wild had both).
 * Diagnostics are deduped by exact file contents: catalog rebuilds happen on every config
 * request + the 30-minute discovery timer, and identical text must not spam the log. */
const tolerantJsonDiagnostics = new Map(); // file → raw text of the last reported invalid version
function readJsonTolerant(file) {
	let raw = null;
	try { raw = fs.readFileSync(path.join(PI_DIR, file), "utf8"); } catch { return null; }
	try {
		const parsed = JSON.parse(raw);
		tolerantJsonDiagnostics.delete(file); // a fixed file rearms the diagnostic for a future regression
		return parsed;
	} catch { /* try JSONC-lite */ }
	const report = (level, message) => {
		if (tolerantJsonDiagnostics.get(file) === raw) return;
		tolerantJsonDiagnostics.set(file, raw);
		(level === "warn" ? console.warn : console.error)(message);
	};
	try {
		const stripped = raw
			.replace(/\/\*[\s\S]*?\*\//g, "")                       // block comments
			.replace(/(^|[^:"'\\])\/\/[^\n\r]*/g, "$1")            // line comments (not the // in https://)
			.replace(/,\s*([}\]])/g, "$1");                         // trailing commas
		const parsed = JSON.parse(stripped);
		report("warn", `[pi-web] ${file} needed a tolerant parse (comments/trailing commas) — pi itself may reject it; reporting once per changed invalid version`);
		return parsed;
	} catch (err) {
		report("error", `[pi-web] ${file} is not parsable JSON: ${err?.message || err}`);
		return null;
	}
}

/** pi-ai builtin catalog lookup (never throws — one broken provider must not kill the list). */
function builtinModelsOf(name) {
	try { return getBuiltinModels(name) || []; } catch { return []; }
}

/** The merged catalog (lib/pi-catalog.mjs): builtin catalog ∪ models-store.json ∪
 *  `.pi/models.json` (user-added providers/models) ∪ auth.json (a provider you logged
 *  into). Rebuilt on every `piModelsStore` refresh and on every /api/pi/config call, so
 *  editing models.json shows up in the picker WITHOUT a server restart. */
function buildCatalog() {
	return buildProviderCatalog({
		store: readJsonSafe("models-store.json") || {},
		modelsJson: readJsonTolerant("models.json") || {},
		auth: readJsonSafe("auth.json") || {},
		builtinModels: builtinModelsOf,
		env: process.env, // PI_WEB_BLOCKED_PROVIDERS (default: github-copilot) is read from here
	});
}

function piConfig() {
	const settings = readJsonSafe("settings.json") || {};
	// THE PICKER OFFERS ONLY WHAT THE WEB UI CAN RUN (user report 2026-10-28: it listed
	// openai / github-copilot / google — providers that exist only in pi's discovery cache
	// or the builtin catalog — while the user had added nvidia alone). A provider counts as
	// usable when a credential resolves (auth.json / models.json) or it is declared keyless.
	// `unavailable` is reported instead of silently dropped; and if NOTHING is usable (a
	// fresh machine with no keys) the full catalog is returned so the picker is not empty.
	const usable = clientProviders(piModelsStore, { onlyUsable: true });
	const fallbackToCatalog = usable.length === 0;
	const providers = fallbackToCatalog ? clientProviders(piModelsStore) : usable;
	const unavailable = fallbackToCatalog ? [] : unavailableProviders(piModelsStore);
	const origins = [...new Set(providers.map((p) => p.origin))];
	// what the provider's own /models said (user request: show the provider's OTHER models too)
	const discovery = [...discoveredModels.entries()].map(([provider, d]) => ({
		provider, found: d.ids?.length || 0, live: d.liveCount ?? d.ids?.length ?? 0,
		added: d.added || 0, at: d.at || null, checkedAt: d.checkedAt || d.at || null,
		stale: d.stale || undefined, error: d.error || undefined,
	}));
	return {
		providers,
		unavailable,
		discovery: discovery.length ? discovery : undefined,
		catalogFallback: fallbackToCatalog || undefined,
		modelSource: providers.length === 0 ? "none" : origins.length === 1 ? origins[0] : origins.join("+"),
		defaults: {
			provider: settings.default_provider || settings.defaultProvider || undefined,
			model: settings.default_model || settings.defaultModel || undefined,
			thinkingLevel: settings.defaultThinkingLevel || undefined,
		},
	};
}

/** Provider credential for a server-side run (auth.json wins, then models.json, then the
 *  keyless placeholder) — the SAME map the hub and the summarizer use, so what the picker
 *  offers is what actually resolves. */
function providerKeyMap() {
	return resolvedKeys(piModelsStore, readJsonSafe("auth.json") || {});
}

// --- auth: auto-generated token for non-loopback access ----------------------
// Blanket gate: EVERY /api/* and /ws/* request from a non-loopback peer requires
// the token. Secure by default: on first boot a token is generated and persisted
// to data/auth-token.txt (print once in the log). Deliberately a HEADER token
// (x-pi-web-token), not a cookie — a custom header cannot be attached cross-origin
// by a random web page, so CSRF is structurally impossible; do NOT swap for cookies.
// Loopback peers skip the gate (OS loopback boundary already authenticates them).
let AUTH_TOKEN = process.env.PI_WEB_TOKEN || "";
const AUTH_TOKEN_FILE = path.join(DATA_DIR, "auth-token.txt");
if (!AUTH_TOKEN) {
	try { AUTH_TOKEN = fs.readFileSync(AUTH_TOKEN_FILE, "utf8").trim(); } catch { /* first boot */ }
	if (!AUTH_TOKEN) {
		AUTH_TOKEN = crypto.randomBytes(24).toString("base64url");
		fs.mkdirSync(DATA_DIR, { recursive: true });
		fs.writeFileSync(AUTH_TOKEN_FILE, AUTH_TOKEN);
	}
}
function isLoopback(req) {
	const ra = String(req?.socket?.remoteAddress || "");
	return ra === "127.0.0.1" || ra === "::1" || ra === "::ffff:127.0.0.1";
}
// The ?token= QUERY form exists for WebSocket upgrades only (WS cannot set custom
// headers). Plain HTTP must use the header: query tokens leak via Referer, browser
// history and reverse-proxy logs, and WS has NO CORS — a foreign page could
// otherwise dial ws://host/ws/…?token=… if the URL ever escaped (grok review
// 2026-10-23). Loopback peers are unaffected (they skip the token gate).
const QUERY_TOKEN_PATH = /^\/ws\//;
function requestToken(req) {
	const h = req?.headers?.["x-pi-web-token"];
	if (h) return String(h);
	let u = null;
	try { u = new URL(String(req?.url || "/"), "http://x"); } catch { return ""; }
	if (!QUERY_TOKEN_PATH.test(u.pathname)) return "";
	return String(u.searchParams.get("token") || "");
}
function tokenMatches(req) {
	// constant-time compare (timing side-channel is low-severity here, but it's one line)
	const given = Buffer.from(requestToken(req));
	const want = Buffer.from(AUTH_TOKEN);
	return given.length === want.length && crypto.timingSafeEqual(given, want);
}
/** Is this Host one of OUR OWN names (localhost / hostname / interface IPs)? */
function isLocalHost(hostHeader) {
	const n = hostName(hostHeader);
	return !!n && LOCAL_NAMES.has(n);
}
/** Loopback peers are trusted only while they address us by a LOCAL name: a reverse
 *  proxy on this machine makes the peer loopback while serving a public Host, and that
 *  path must present the token (grok review 2026-10-23). Local names stay exempt on any
 *  port, as before (that is the pre-existing loopback trust, not new looseness). */
function authorized(req) {
	if (isLoopback(req) && isLocalHost(req?.headers?.host)) return true;
	return !!(AUTH_TOKEN && tokenMatches(req));
}

// --- origin-gate mode (2026-10-23, grok-reviewed) -----------------------------
// The Host/Origin allowlist defends the LOOPBACK TRUST EXEMPTION (a rebinding page
// served from evil.com:PORT whose DNS flips to 127.0.0.1 arrives as a loopback peer
// and would otherwise skip the token). It is NOT a second factor on the token: for a
// remote peer that presents the token it added no security and broke every custom
// DNS name (the 2026-10-23 session-sharing incident). So the strictness is a knob:
//   auto   (default) — gate loopback peers only; remote peers need the token
//   strict           — gate every /api/* + WS peer (the pre-2026-10-23 behaviour)
//   off              — no gate at all — FOOT-GUN: a rebinding page can then read
//                      /api/sessions and friends with NO token (warned at boot)
const ORIGIN_GATE = (() => {
	const v = String(process.env.PI_WEB_ORIGIN_GATE || "auto").trim().toLowerCase();
	return v === "strict" || v === "off" ? v : "auto";
})();
/** Should the Host/Origin allowlist be enforced for this request? */
function originGateApplies(req) {
	if (ORIGIN_GATE === "off") return false;
	if (ORIGIN_GATE === "strict") return true;
	return isLoopback(req);
}

// --- browser-origin allowlist (DNS-rebinding defense) ------------------------
// Loopback-trust alone is not a browser boundary: a rebinding hostname (or a
// public DNS name that already points at 127.0.0.1, e.g. *.nip.io / localtest.me)
// makes an attacker page SAME-ORIGIN with this server while the socket is
// loopback — every loopback-exempt route becomes readable. Fix: privileged
// routes require BOTH the Host header AND the Origin header (when the browser
// sends one) to name a host this server is ACTUALLY reachable on. The same set
// backs the /ws/sync + /ws/agent upgrade gates and the terminal hub. Custom DNS
// names / reverse proxies: add them via PI_WEB_TERM_ORIGIN.
// Matching is EXACT on `host:port`. A missing Origin port means the SCHEME DEFAULT
// (http→80, https→443) and a portless Host is tried as the app port plus 80/443 — so a
// TLS reverse proxy works by listing its public form (`PI_WEB_TERM_ORIGIN=name:443`)
// without ever accepting "any port" on an allowlisted name (which would reopen
// `Origin: http://localhost:3000` → CSRF from any other local app; grok review 2026-10-23).
const ALLOWED_HOSTS = new Set(); // exact `host:port` entries — matching is EXACT
// Names that mean "this machine". Only these Hosts keep the loopback token exemption:
// a local reverse proxy makes the peer loopback while serving a PUBLIC Host, and that
// must not become a token-free path to the whole API (grok review 2026-10-23).
const LOCAL_NAMES = new Set();
/** Canonical hostname: lowercase, trailing FQDN dot stripped, port stripped,
 *  IPv6 kept bracketed (`[::1]:8787` → `[::1]`). Returns "" when there is nothing. */
function hostName(h) {
	let v = String(h || "").toLowerCase().trim().replace(/\.+$/, "");
	if (!v) return "";
	if (v.startsWith("[")) { const i = v.indexOf("]"); return i < 0 ? v : v.slice(0, i + 1); }
	const i = v.lastIndexOf(":");
	return i < 0 ? v : v.slice(0, i);
}
(function buildAllowedHosts() {
	const port = String(PORT);
	const add = (h) => {
		const n = hostName(h);
		if (!n) return;
		ALLOWED_HOSTS.add(`${n}:${port}`);
		LOCAL_NAMES.add(n); // our own names → loopback callers stay token-exempt
	};
	add("localhost");
	add("127.0.0.1");
	add("[::1]");
	try { add(os.hostname()); } catch { /* hostname unavailable */ }
	try {
		for (const n of Object.values(os.networkInterfaces()).flat()) {
			if (!n || n.internal || !n.address) continue;
			const fam = String(n.family); // Node historically: "IPv4"/"IPv6" (older: 4/6)
			const addr = String(n.address).split("%")[0]; // strip IPv6 zone id
			if (fam === "IPv4" || fam === "4") add(addr);
			else if (fam === "IPv6" || fam === "6") add(`[${addr}]`);
		}
	} catch { /* ignore */ }
	// extra names (reverse proxy, custom DNS) — host or host:port, comma-separated
	// (scheme stripped, bare IPv6 bracket-wrapped — "http://box.local/" must match)
	for (const extra of (process.env.PI_WEB_TERM_ORIGIN || "").split(",")) {
		let v = extra.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
		if (!v) continue;
		const isV6 = !v.includes("]") && (v.match(/:/g) || []).length > 1;
		if (isV6) v = `[${v}]`;
		const hasPort = isV6 ? v.includes("]:") : v.includes(":");
		// extras are PUBLIC names (reverse proxy / custom DNS): an entry, but NOT local
		// trust — a loopback peer reaching them must still present the token. A TLS proxy
		// needs the public port spelled out (`PI_WEB_TERM_ORIGIN=name:443`) because the
		// Origin's scheme default is what gets matched.
		ALLOWED_HOSTS.add(hasPort ? v : `${v}:${port}`);
	}
})();
/** Exact `host:port` candidates for a Host value: `n:p` → itself, a portless `n`
 *  → the app port plus the scheme defaults (80/443) — a proxy-forwarded portless Host
 *  therefore matches an entry the operator actually listed (never "any port"). */
function hostCandidates(h) {
	const v = String(h || "").toLowerCase().trim().replace(/\.+$/, "");
	if (!v) return [];
	const hasPort = v.startsWith("[") ? /\]:\d+$/.test(v) : /:\d+$/.test(v);
	if (hasPort) return [v];
	const n = hostName(v);
	return n ? [`${n}:${PORT}`, `${n}:80`, `${n}:443`] : [];
}
function headerHostAllowed(hostHeader) {
	let h = String(hostHeader || "").toLowerCase().trim();
	if (!h) return false;
	h = h.replace(/\.+$/, ""); // FQDN trailing dot: "localhost." → "localhost"
	// EXACT entries only (no port-insensitive comparison): accepting any port on an
	// allowlisted name would also accept `Origin: http://localhost:3000` from any other
	// local app — CSRF onto every non-always-token route (grok review 2026-10-23).
	return hostCandidates(h).some((v) => ALLOWED_HOSTS.has(v));
}
// Privileged scope (2026-10-21 r2): EVERY /api/* route except /api/health — a rebound page may not
// read session content via un-gated GETs either (/api/agent/session/:id returns message bodies).
function browserOriginAllowed(req) {
	if (!headerHostAllowed(req?.headers?.host)) return false; // rebinding/nip.io Host fails here
	const origin = req?.headers?.origin;
	if (!origin) return true; // non-browser — token gate still applies where required
	let u = null;
	try { u = new URL(origin); } catch { return false; } // malformed Origin ("null") → fail closed
	const n = hostName(u.host);
	if (!n) return false;
	// an Origin always carries a scheme, so a MISSING port is the scheme default
	// (http→80, https→443) — `https://name` therefore needs `name:443` in the
	// allowlist; an unknown scheme without an explicit port fails closed
	const p = u.port || (u.protocol === "https:" ? "443" : u.protocol === "http:" ? "80" : "");
	return !!p && ALLOWED_HOSTS.has(`${n}:${p}`);
}

// --- MIME types -------------------------------------------------------------
const MIME = {
	".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
	".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".map": "application/json",
};

// --- app ----------------------------------------------------------------------
const app = new Hono();

app.use("*", async (c, next) => {
	const incoming = c.env?.incoming;
	const guarded = c.req.path.startsWith("/api/") && c.req.path !== "/api/health";
	// ORDER: origin gate FIRST, then the token gate. Authorization depends on the Host
	// too (a loopback peer is token-exempt only for LOCAL Hosts), so a loopback request
	// naming a foreign Host must still report 403 (rebinding defence) instead of 401,
	// while one naming an allowlisted PUBLIC name falls through to the token check.
	if (guarded && originGateApplies(incoming) && !browserOriginAllowed(incoming)) {
		return c.json({ error: "forbidden — Host/Origin not allowlisted for /api/* routes (custom names: PI_WEB_TERM_ORIGIN; disable with PI_WEB_ORIGIN_GATE=off)" }, 403);
	}
	// blanket auth gate: every /api/* call needs the token unless it is a loopback caller
	// addressing us by a local name (health is exempt — build/uptime only, no secrets)
	if (guarded && !authorized(incoming)) {
		return c.json({ error: "unauthorized — set x-pi-web-token (see data/auth-token.txt)" }, 401);
	}
	const start = Date.now();
	await next();
	if (c.req.path.startsWith("/api/")) {
		const line = `${c.req.method} ${c.req.path} -> ${c.res.status} (${Date.now() - start}ms)`;
		if (c.res.status >= 400) console.error("[pi-web]", line);
		else dlog(line);
	}
});

app.get("/api/health", (c) => {
	// TRANSFER POLICY (tail-first plan, 2026-10-24): the client decides tail-only
	// vs full backfill from navigator.connection + this netClass fallback (the
	// HTTP layer cannot see the client's link type — peer/Host classification is
	// the server's only signal; the browser's NIA outranks it client-side).
	const peer = c.env?.incoming?.socket?.remoteAddress || c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "";
	const host = c.req.header("host") || "";
	// Host parsing + private-range classification live in lib/net-class.mjs: pure,
	// unit-tested, IPv6-aware (the old inline split(":")[0] broke every IPv6 host).
	const netClass = netClassOf(peer, host);
	return c.json({ ok: true, bootId: BOOT_ID, buildId: BUILD_ID, piDir: PI_DIR, netClass });
});
app.get("/api/version", (c) => c.json({ buildId: BUILD_ID, bootId: BOOT_ID }));
// Destructive control is deliberately stricter than the normal localhost exemption:
// loopback + local Host + explicit token, with Origin validation even when the global
// origin gate is "off". Query tokens are not accepted on HTTP (header only by requestToken).
app.post("/api/server/shutdown", (c) => {
	const req = c.env?.incoming;
	if (!isLoopback(req) || !isLocalHost(req?.headers?.host)) {
		return c.json({ error: "forbidden — server shutdown is loopback-only" }, 403);
	}
	if (req?.headers?.origin && !browserOriginAllowed(req)) {
		return c.json({ error: "forbidden — shutdown Origin is not allowlisted" }, 403);
	}
	if (!AUTH_TOKEN || !tokenMatches(req)) {
		return c.json({ error: "unauthorized — shutdown requires x-pi-web-token even on localhost" }, 401);
	}
	// Do not closeAllConnections() until THIS 202 response has actually flushed.
	scheduleShutdownAfterResponse(c.env?.outgoing);
	return c.json({ ok: true, accepted: true, pid: process.pid, bootId: BOOT_ID }, 202);
});
app.get("/api/pi/config", (c) => { refreshModelsStore(); agentHub.defaultModelId = piDefaultModelId(); return c.json(piConfig()); });
// pi system-prompt files — mirror pi-coding-agent resource-loader resolution exactly:
// trusted-project .pi/SYSTEM.md wins over agentDir SYSTEM.md (per-name, NOT combined);
// SYSTEM.md REPLACES pi's default prompt, APPEND_SYSTEM.md appends to it.
// Trust gate mirrors @agegr/pi-web: a project needs trust only if its .pi holds
// config resources; trust.json read failure = fail-closed (untrusted).
const TRUST_REQUIRED_FILES = ["settings.json", "mcp.json", "extensions", "skills", "prompts", "themes", "SYSTEM.md", "APPEND_SYSTEM.md"];
function projectNeedsTrust(projectDir) {
	try {
		const dotPi = path.join(projectDir, ".pi");
		if (fs.lstatSync(dotPi).isSymbolicLink()) return true;
		return TRUST_REQUIRED_FILES.some((n) => { try { fs.lstatSync(path.join(dotPi, n)); return true; } catch { return false; } });
	} catch { return false; }
}
function isProjectTrusted(projectDir, agentDir) {
	// pi's ProjectTrustStore.getEntry uses findNearestTrustEntry: walk UP from the
	// project dir to the nearest trust.json entry (ancestors count). Mirror that.
	try {
		const trust = JSON.parse(fs.readFileSync(path.join(agentDir, "trust.json"), "utf8"));
		let dir = path.resolve(projectDir);
		for (;;) {
			const v = trust[dir];
			if (v === true || v === false) return v;
			const parent = path.dirname(dir);
			if (parent === dir) return false; // reached root with no entry → untrusted (fail-closed)
			dir = parent;
		}
	} catch { return false; } // unreadable trust.json → fail-closed, like pi-web
}
// Effective system prompt for the SERVER-SIDE agent. Precedence lives in ONE place
// (lib/system-prompt.mjs) so the hub and /api/pi/system cannot drift:
//   WEB_SYSTEM.md > trusted project .pi/SYSTEM.md > global SYSTEM.md.
//   APPEND_SYSTEM.md is NOT read (pi's file; the web prompt is self-contained).
// When NO prompt file exists the resolver returns a BUILT-IN prompt composed in code
// (pi-style sections: preamble/tools/rules/cwd) instead of undefined: pi-agent-core has
// no built-in preamble and the hub only passes a systemPrompt when it is truthy, so the
// old "undefined" case left the web agent with no prompt at all (2026-10-25).
// Runtime-safe: AGENT_DIR/WORKSPACE_DIR are initialized before any call.
function systemPromptReader() {
	return (p) => {
		try {
			const st = fs.statSync(p);
			return st.isFile() && st.size <= 1024 * 1024 ? fs.readFileSync(p, "utf8") : undefined;
		} catch { return undefined; }
	};
}
function resolveEffectiveSystemPrompt(toolNames) {
	const needsTrust = projectNeedsTrust(WORKSPACE_DIR);
	const trusted = !needsTrust || isProjectTrusted(WORKSPACE_DIR, AGENT_DIR);
	return resolveSystemPrompt({
		agentDir: AGENT_DIR,
		workspaceDir: WORKSPACE_DIR,
		trusted,
		read: systemPromptReader(),
		docsPath: piDocsPath(),
		// the allow-list-driven tool line (user decision 2026-12-22): callers pass the ACTUAL
		// per-session tool names (agent-hub getTools result), so the prompt can never name a
		// filtered-out tool and survives extension hot-reloads
		tools: toolNames,
	});
}
/** The pi docs to advertise in the built-in prompt — only when they exist (a deployment
 *  without pi_dir must not get a <docs> section pointing at a missing file). */
function piDocsPath() {
	const docs = path.join(AGENT_DIR, "docs");
	if (fs.existsSync(docs)) return docs;
	const readme = path.join(AGENT_DIR, "README.md");
	return fs.existsSync(readme) ? readme : null;
}
function effectiveSystemPrompt(toolNames) {
	return resolveEffectiveSystemPrompt(toolNames).text;
}
function systemFileMeta(p, scope, name) {
	try {
		const st = fs.statSync(p);
		return { name, scope, path: p, exists: true, size: st.size, mtimeMs: Math.round(st.mtimeMs), content: st.size <= 1024 * 1024 ? fs.readFileSync(p, "utf8") : undefined };
	} catch { return { name, scope, path: p, exists: false }; }
}
app.get("/api/pi/system", (c) => {
	const agentDir = path.resolve(PI_DIR);
	// "same ws as local pi": the workspace pi runs in — PI_WS env, else the dir
	// containing the agent dir (C:/pi-windows-x64/.pi → C:/pi-windows-x64)
	const projectDir = path.resolve(process.env.PI_WS || path.resolve(PI_DIR, ".."));
	const needsTrust = projectNeedsTrust(projectDir);
	const trusted = !needsTrust || isProjectTrusted(projectDir, agentDir);
	const files = [
		systemFileMeta(path.join(agentDir, "WEB_SYSTEM.md"), "web", "WEB_SYSTEM.md"),
		systemFileMeta(path.join(projectDir, ".pi", "SYSTEM.md"), "project", "SYSTEM.md"),
		systemFileMeta(path.join(agentDir, "SYSTEM.md"), "global", "SYSTEM.md"),
		// NOTE: APPEND_SYSTEM.md is pi's file and is NOT read by the web path (2026-10-25)
		// — the web prompt is WEB_SYSTEM.md alone, so it is not listed here either.
	];
	const pick = (name) => files.find((f) => f.name === name && f.scope === "project" && f.exists && trusted) || files.find((f) => f.name === name && f.scope === "global" && f.exists) || null;
	// base precedence: WEB_SYSTEM.md (web-UI-only filename — the TUI never reads
	// it, so it can't leak; research-confirmed exact-filename discovery) >
	// SYSTEM.md (project trusted > global) > pi default. No trust gate on the
	// web file: it is the web UI's own config, not a repo-supplied resource.
	const webBase = files.find((f) => f.name === "WEB_SYSTEM.md" && f.exists) || null;
	const base = webBase || pick("SYSTEM.md");
	// the ACTUAL text the server-side agent gets — resolved through the same module the
	// hub uses, so "effective" here is not a re-implementation that can drift. When no
	// file exists this is a code-composed prompt, reported as source "builtin" (the old
	// label "pi default" was misleading: nothing injects a pi default in this server).
	const resolved = resolveSystemPrompt({
		agentDir,
		workspaceDir: projectDir,
		trusted,
		// separator-tolerant: the lib joins with "/" (it is runtime-agnostic), path.join
		// produced "\" — an exact string compare silently missed and reported the BUILT-IN
		// prompt while naming the file as the winner (caught by the live check 2026-10-25).
		read: (p) => {
			const norm = (x) => String(x).replace(/[\\/]+/g, "/");
			const m = files.find((f) => norm(f.path) === norm(p) && f.exists);
			return m ? m.content : undefined;
		},
		// keep this preview in sync with what sessions actually get: the same allow-listed tool
		// OBJECTS the hub passes (per-session peer narrowing is the only difference, and this
		// endpoint is session-agnostic)
		tools: [...builtinTools, ...extensionTools]
			.filter((t) => !TOOLS_ALLOW.length || TOOLS_ALLOW.includes(String(t.name).toLowerCase()))
			.map((t) => ({ name: t.name, description: t.description })),
		docsPath: (() => {
			const d = path.join(agentDir, "docs");
			if (fs.existsSync(d)) return d;
			const r = path.join(agentDir, "README.md");
			return fs.existsSync(r) ? r : null;
		})(),
	});
	// server computes precedence so the client can't drift from pick() (sonnet review)
	for (const f of files) f.wins = f === base;
	// NOTE: projectDir = PI_WS env || parent of agentDir — assumes .pi is a direct
	// child of the workspace root. Git worktrees with a non-standard .pi location
	// would need PI_WS set explicitly (same caveat @agegr's UI handles via its
	// roots-from-pi-sessions discovery).
	// 1MB content cap (vs 256KB in generic file browsers): these are 4 fixed,
	// typically-tiny config files, not arbitrary user files.
	return c.json({
		agentDir, projectDir, needsTrust, trusted,
		effective: {
			base: base ? base.path : "built-in web default (composed in code)",
			source: resolved.source,
			chars: resolved.text.length,
			// the ACTUAL prompt text (any size: these are prompt files, capped at 1MB) so
			// the client uses the server's resolution verbatim instead of re-implementing
			// the precedence — the in-browser agent and the dialog both read this.
			text: resolved.text,
		},
		files,
	}, 200, { "Cache-Control": "no-cache" });
});
// --- pi extension + workspace tool bridge -------------------------------------
// Loads the user's pi extensions (.pi/extensions/*.ts) server-side with a tiny
// shim for @earendil-works/pi-coding-agent (defineTool identity — extensions only
// need registerTool; type-only imports are erased by node's TS stripping), and
// exposes their tools + built-in workspace tools to the web agent via an exec
// bridge. Built-in fs tools are path-contained to allowedRoots (realpath both
// sides); extension code is trusted by definition (same as the pi TUI loading it).
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { diffLines } from "diff";

const WORKSPACE_DIR = path.resolve(process.env.PI_WS || path.resolve(PI_DIR, ".."));
const AGENT_DIR = path.resolve(PI_DIR);
const EXT_STAGE = path.join(DATA_DIR, "ext-loader");
const RUNTIME_MODULES = path.resolve(process.env.PI_WEB_RUNTIME_MODULES || path.join(EXEC_DIR, "runtime", "node_modules"));

function allowedRootsReal() {
	const roots = new Set();
	for (const r of [WORKSPACE_DIR, AGENT_DIR]) {
		try { roots.add(fs.realpathSync(r)); } catch { roots.add(path.resolve(r)); }
	}
	return roots;
}
// GLM/agent path-arg normalization: strip wrapping quotes/backticks, expand ~,
// collapse over-escaped backslashes, convert Git Bash /c/... → C:/...
function normalizePathArg(p) {
	let s = String(p ?? "").trim();
	s = s.replace(/^["'`“”‘’]+/, "").replace(/["'`“”‘’]+$/, "").trim();
	if (s === "~" || s.startsWith("~/")) s = path.join(os.homedir(), s.slice(1));
	const gm = s.match(/^\/(?:c|d|e)\/(.*)$/i); // Git Bash /c/...
	if (gm) s = `${gm[0][1].toUpperCase()}:/${gm[1]}`;
	s = s.replace(/\\{2,}/g, "\\"); // collapse over-escaped backslashes
	return s;
}
// GLM pastes read_file output WITH line-number prefixes — strip as a match variant
const LINE_NUM_PREFIX = /^\s*\d+\s*[|:]\s?/;
function stripLineNumberPrefixes(s) {
	const lines = s.split("\n");
	if (!lines.every((l) => l === "" || LINE_NUM_PREFIX.test(l))) return s;
	return lines.map((l) => l.replace(LINE_NUM_PREFIX, "")).join("\n");
}
const ZW_CHARS = /[\u200B-\u200F\uFEFF\u2060\u00AD]/g;

function assertInsideRoots(p, { mustExist = false } = {}) {
	const pathArg = normalizePathArg(p);
	// relative paths anchor to the workspace (not server cwd)
	const resolved = path.isAbsolute(pathArg) ? path.resolve(pathArg) : path.resolve(WORKSPACE_DIR, pathArg);
	let probe = resolved;
	// walk up to the nearest existing ancestor, realpath it (defeats symlink/.. escapes)
	while (true) {
		let rp;
		try { rp = fs.realpathSync(probe); } catch { /* not found — go up */ }
		if (rp) {
			if (![...allowedRootsReal()].some((root) => rp === root || rp.startsWith(root + path.sep))) throw new Error("path outside workspace: " + p);
			break;
		}
		const parent = path.dirname(probe);
		if (parent === probe) throw new Error("path outside workspace: " + p);
		probe = parent;
	}
	if (mustExist && !fs.existsSync(resolved)) throw new Error("not found: " + p);
	return resolved;
}

// bash: mirrors pi-coding-agent's bash tool (see tool comment below)
const PI_BIN_DIR = path.join(PI_DIR, "bin");
function getShellEnv() {
	// PATH prepend: PI bin dir (fd/rg) + the bash dir (msys DLL resolution —
	// without usr\bin on PATH, bin\bash.exe runs silently from a bare environment)
	// + the RUNNING node's dir (user report: `node` must work inside bash even
	// when the server itself was launched from a shell without node on PATH)
	const key = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
	const cur = process.env[key] ?? "";
	const entries = cur.split(path.delimiter).filter(Boolean);
	const add = [PI_BIN_DIR, path.dirname(BASH_PATH), path.dirname(process.execPath)].filter((d) => !entries.includes(d));
	return { ...process.env, [key]: [...add, cur].filter(Boolean).join(path.delimiter) };
}
const sanitizeOutput = (s) => s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "");
function killProcessTree(pid) {
	// System32 taskkill (PATH-independent), /F /T = tree; detached + consumed error
	try {
		const tk = spawn(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", detached: true, windowsHide: true });
		tk.once("error", () => {});
	} catch { /* ignore */ }
}
function waitForChildProcess(child, onSettled) {
	// port of pi's waitForChildProcess: resolve on exit only after stdout/stderr pipes
	// end or fall idle (100ms grace, re-armed per chunk) — a short-lived child can exit
	// while a detached descendant keeps the pipe open (hang) or still writes (lost tail).
	// Single finalize guard shared by exit/idle/error paths (no double-resolve).
	// onSettled fires exactly once when finalization starts (timeout-race visibility).
	return new Promise((resolve) => {
		const GRACE = 100;
		let settled = false, exited = false, code = null, errMessage = null, idleTimer;
		let soEnd = !child.stdout, seEnd = !child.stderr;
		const fin = (err) => { if (settled) return; settled = true; clearTimeout(idleTimer); try { onSettled?.(); } catch {} try { child.stdout?.destroy(); child.stderr?.destroy(); } catch {} resolve({ code, err: err ?? errMessage }); };
		const maybe = () => { if (exited && soEnd && seEnd) fin(); };
		const arm = () => { if (settled) return; clearTimeout(idleTimer); idleTimer = setTimeout(() => fin(), GRACE); };
		child.stdout?.once("end", () => { soEnd = true; maybe(); });
		child.stderr?.once("end", () => { seEnd = true; maybe(); });
		child.stdout?.on("data", () => { if (exited && !settled) arm(); });
		child.stderr?.on("data", () => { if (exited && !settled) arm(); });
		child.once("error", (err) => { errMessage = String(err?.message || err); fin(errMessage); });
		child.once("exit", (c) => { exited = true; code = c; maybe(); if (!settled) arm(); });
		child.once("close", (c) => { code = code ?? c; fin(); });
	});
}
function truncateTail(text, maxLines, maxBytes) {
	// pi truncate.js: keep the LAST maxLines lines within maxBytes; spill full output
	// to a temp file when truncated and return a note with its path
	const lines = text.split("\n");
	if (lines.length <= maxLines && Buffer.byteLength(text) <= maxBytes) return { text, truncated: false };
	let out = lines.slice(-maxLines).join("\n");
	if (Buffer.byteLength(out) > maxBytes) out = out.slice(-maxBytes);
	let fullPath;
	try {
		fullPath = path.join(os.tmpdir(), `pi-web-bash-${Date.now()}.log`);
		fs.writeFileSync(fullPath, text, "utf8");
	} catch { /* temp spill best-effort */ }
	const shown = out.split("\n").length;
	return { text: out, truncated: true, note: `[Showing last ${shown} of ${lines.length} lines. Full output: ${fullPath ?? "(spill failed)"}]` };
}

// edit tool: port of pi-coding-agent's edit-diff.js + file-mutation-queue.js
function detectLineEnding(content) {
	const crlfIdx = content.indexOf("\r\n"), lfIdx = content.indexOf("\n");
	if (lfIdx === -1 || crlfIdx === -1) return "\n";
	return crlfIdx < lfIdx ? "\r\n" : "\n";
}
const normalizeToLF = (text) => text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
const restoreLineEndings = (text, ending) => (ending === "\r\n" ? text.replace(/\n/g, "\r\n") : text);
function normalizeForFuzzyMatch(text) {
	return text.normalize("NFKC").split("\n").map((l) => l.trimEnd()).join("\n")
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}
function splitLinesWithEndings(content) { return content.match(/[^\n]*\n|[^\n]+/g) ?? []; }
function getLineSpans(content) {
	let offset = 0;
	return splitLinesWithEndings(content).map((line) => { const span = { start: offset, end: offset + line.length }; offset = span.end; return span; });
}
function fuzzyFindText(content, oldText) {
	const exactIndex = content.indexOf(oldText);
	if (exactIndex !== -1) return { found: true, index: exactIndex, matchLength: oldText.length, usedFuzzyMatch: false };
	const fuzzyContent = normalizeForFuzzyMatch(content);
	const fuzzyOldText = normalizeForFuzzyMatch(oldText);
	const fuzzyIndex = fuzzyContent.indexOf(fuzzyOldText);
	if (fuzzyIndex === -1) return { found: false, index: -1, matchLength: 0, usedFuzzyMatch: false };
	return { found: true, index: fuzzyIndex, matchLength: fuzzyOldText.length, usedFuzzyMatch: true };
}
function countOccurrences(content, oldText) {
	const fc = normalizeForFuzzyMatch(content), fo = normalizeForFuzzyMatch(oldText);
	return fc.split(fo).length - 1;
}
function applyReplacements(content, replacements, offset = 0) {
	let result = content;
	for (let i = replacements.length - 1; i >= 0; i--) {
		const r = replacements[i], mi = r.matchIndex - offset;
		result = result.substring(0, mi) + r.newText + result.substring(mi + r.matchLength);
	}
	return result;
}
function getReplacementLineRange(lines, replacement) {
	const rs = replacement.matchIndex, re = replacement.matchIndex + replacement.matchLength;
	let startLine = -1;
	for (let i = 0; i < lines.length; i++) { if (rs >= lines[i].start && rs < lines[i].end) { startLine = i; break; } }
	if (startLine === -1) throw new Error("Replacement range is outside the base content.");
	let endLine = startLine;
	while (endLine < lines.length && lines[endLine].end < re) endLine++;
	if (endLine >= lines.length) throw new Error("Replacement range is outside the base content.");
	return { startLine, endLine: endLine + 1 };
}
function applyReplacementsPreservingUnchangedLines(originalContent, baseContent, replacements) {
	const originalLines = splitLinesWithEndings(originalContent);
	const baseLines = getLineSpans(baseContent);
	if (originalLines.length !== baseLines.length) throw new Error("Cannot preserve unchanged lines because the base content has a different line count.");
	const groups = [];
	for (const replacement of [...replacements].sort((a, b) => a.matchIndex - b.matchIndex)) {
		const range = getReplacementLineRange(baseLines, replacement);
		const current = groups[groups.length - 1];
		if (current && range.startLine < current.endLine) { current.endLine = Math.max(current.endLine, range.endLine); current.replacements.push(replacement); continue; }
		groups.push({ ...range, replacements: [replacement] });
	}
	let originalLineIndex = 0, result = "";
	for (const group of groups) {
		result += originalLines.slice(originalLineIndex, group.startLine).join("");
		const gs = baseLines[group.startLine].start, ge = baseLines[group.endLine - 1].end;
		result += applyReplacements(baseContent.slice(gs, ge), group.replacements, gs);
		originalLineIndex = group.endLine;
	}
	return result + originalLines.slice(originalLineIndex).join("");
}
function applyEditsToNormalizedContent(normalizedContent, edits, path) {
	const normalizedEdits = edits.map((e) => ({ oldText: normalizeToLF(String(e.oldText ?? "")), newText: normalizeToLF(String(e.newText ?? "")) }));
	for (let i = 0; i < normalizedEdits.length; i++) {
		if (normalizedEdits[i].oldText.length === 0) throw new Error(`edits[${i}].oldText must not be empty in ${path}.`);
	}
	const initialMatches = normalizedEdits.map((e) => fuzzyFindText(normalizedContent, e.oldText));
	const usedFuzzyMatch = initialMatches.some((m) => m.usedFuzzyMatch);
	const base = usedFuzzyMatch ? normalizeForFuzzyMatch(normalizedContent) : normalizedContent;
	const matched = [];
	for (let i = 0; i < normalizedEdits.length; i++) {
		const m = fuzzyFindText(base, normalizedEdits[i].oldText);
		if (!m.found) throw new Error(`Could not find edits[${i}] in ${path}. The oldText must match exactly including all whitespace and newlines.`);
		const occ = countOccurrences(base, normalizedEdits[i].oldText);
		if (occ > 1) throw new Error(`Found ${occ} occurrences of edits[${i}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`);
		matched.push({ editIndex: i, matchIndex: m.index, matchLength: m.matchLength, newText: normalizedEdits[i].newText });
	}
	matched.sort((a, b) => a.matchIndex - b.matchIndex);
	for (let i = 1; i < matched.length; i++) {
		const prev = matched[i - 1], cur = matched[i];
		if (prev.matchIndex + prev.matchLength > cur.matchIndex) throw new Error(`edits[${prev.editIndex}] and edits[${cur.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`);
	}
	const newContent = usedFuzzyMatch
		? applyReplacementsPreservingUnchangedLines(normalizedContent, base, matched)
		: applyReplacements(base, matched);
	if (normalizedContent === newContent) throw new Error(`No changes made to ${path}. The replacements produced identical content.`);
	return { baseContent: normalizedContent, newContent };
}
const fileMutationQueues = new Map();
let mutationRegistration = Promise.resolve();
async function withFileMutationQueue(filePath, fn) {
	// serialize mutations per file (realpath key — symlink aliases queue together);
	// different files still run in parallel (pi file-mutation-queue.js)
	const registration = mutationRegistration.then(async () => {
		let key = path.resolve(filePath);
		try { key = fs.realpathSync(key); } catch { /* missing → resolved path */ }
		const current = fileMutationQueues.get(key) ?? Promise.resolve();
		let releaseNext;
		const nextQueue = new Promise((r) => (releaseNext = r));
		fileMutationQueues.set(key, current.then(() => nextQueue));
		return { current, releaseNext };
	});
	mutationRegistration = registration.then(() => undefined, () => undefined);
	const { current, releaseNext } = await registration;
	await current;
	try { return await fn(); } finally { releaseNext(); }
}
function generateDiffString(oldContent, newContent, contextLines = 4) {
	const parts = diffLines(oldContent, newContent);
	const output = [];
	const oldLines = oldContent.split("\n"), newLines = newContent.split("\n");
	const w = String(Math.max(oldLines.length, newLines.length)).length;
	let oldNum = 1, newNum = 1, lastWasChange = false, firstChangedLine;
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		const raw = part.value.split("\n");
		if (raw[raw.length - 1] === "") raw.pop();
		if (part.added || part.removed) {
			if (firstChangedLine === undefined) firstChangedLine = newNum;
			for (const line of raw) {
				if (part.added) { output.push(`+${String(newNum).padStart(w, " ")} ${line}`); newNum++; }
				else { output.push(`-${String(oldNum).padStart(w, " ")} ${line}`); oldNum++; }
			}
			lastWasChange = true;
		} else {
			const nextIsChange = i < parts.length - 1 && (parts[i + 1].added || parts[i + 1].removed);
			const hasLeading = lastWasChange, hasTrailing = nextIsChange;
			if (hasLeading && hasTrailing) {
				if (raw.length <= contextLines * 2) { for (const line of raw) { output.push(` ${String(oldNum).padStart(w, " ")} ${line}`); oldNum++; newNum++; } }
				else {
					for (const line of raw.slice(0, contextLines)) { output.push(` ${String(oldNum).padStart(w, " ")} ${line}`); oldNum++; newNum++; }
					output.push(` ${"".padStart(w, " ")} ...`); oldNum += raw.length - contextLines * 2; newNum += raw.length - contextLines * 2;
					for (const line of raw.slice(raw.length - contextLines)) { output.push(` ${String(oldNum).padStart(w, " ")} ${line}`); oldNum++; newNum++; }
				}
			} else if (hasLeading) {
				const shown = raw.slice(0, contextLines);
				for (const line of shown) { output.push(` ${String(oldNum).padStart(w, " ")} ${line}`); oldNum++; newNum++; }
				if (raw.length > shown.length) { output.push(` ${"".padStart(w, " ")} ...`); oldNum += raw.length - shown.length; newNum += raw.length - shown.length; }
			} else if (hasTrailing) {
				const skipped = Math.max(0, raw.length - contextLines);
				if (skipped > 0) { output.push(` ${"".padStart(w, " ")} ...`); oldNum += skipped; newNum += skipped; }
				for (const line of raw.slice(skipped)) { output.push(` ${String(oldNum).padStart(w, " ")} ${line}`); oldNum++; newNum++; }
			} else { oldNum += raw.length; newNum += raw.length; }
			lastWasChange = false;
		}
	}
	return { diff: output.join("\n"), firstChangedLine };
}
function generateUnifiedPatch(pathArg, oldContent, newContent, contextLines = 4) {
	// minimal unified patch from jsdiff line parts (pi uses Diff.createTwoFilesPatch)
	const parts = diffLines(oldContent, newContent);
	const oldLines = oldContent.split("\n"), newLines = newContent.split("\n");
	let out = [`--- ${pathArg}`, `+++ ${pathArg}`];
	let on = 1, nn = 1;
	const hunk = [];
	const flush = (ctxBefore, ctxAfter) => {
		if (!hunk.length) return;
		out.push(`@@ -${on - ctxBefore},${ctxBefore + hunk.filter((l) => !l.startsWith("+")).length} +${nn - ctxAfter},${ctxAfter + hunk.filter((l) => !l.startsWith("-")).length} @@`);
		out.push(...hunk);
		hunk.length = 0;
	};
	// simple whole-file hunk (context-limited hunking is cosmetic for details.diff)
	for (const part of parts) {
		const raw = part.value.split("\n");
		if (raw[raw.length - 1] === "") raw.pop();
		for (const line of raw) {
			if (part.added) { hunk.push("+" + line); nn++; }
			else if (part.removed) { hunk.push("-" + line); on++; }
			else { hunk.push(" " + line); on++; nn++; }
		}
	}
	flush(0, 0);
	return out.join("\n") + (contextLines ? "" : "");
}

// bash: verified working at C:\Git\usr\bin\bash.exe (portable Git at C:\Git —
// NOT Program Files; bin\bash.exe silently fails to load msys DLLs from a bare
// environment). Override with PI_WEB_BASH_SHELL if Git ever moves.
const BASH_PATH = process.env.PI_WEB_BASH_SHELL || "C:\\Git\\usr\\bin\\bash.exe";
const BASH_ENABLED = process.env.PI_WEB_BASH !== "0" && fs.existsSync(BASH_PATH); // on by default; PI_WEB_BASH=0 to disable
const builtinTools = [
	{
		name: "read_file", label: "Read file", source: "builtin",
		description: "Read a text file from the local pi workspace. Path must be inside the workspace.",
		parameters: { type: "object", properties: { path: { type: "string", description: "file path (absolute or workspace-relative)" }, offset: { type: "number", description: "1-based line offset (optional)" }, limit: { type: "number", description: "max lines (optional, default 400)" } }, required: ["path"] },
		async execute(_id, params) {
			const p = assertInsideRoots(params.path, { mustExist: true });
			const st = fs.statSync(p);
			const mime = imageMimeOf(p);
			if (mime) {
				// reading an image as text turns it into a base64 blob in the transcript (~120k tokens).
				const dim = imageSize(fs.readFileSync(p).subarray(0, 64 * 1024));
				throw new Error(`${path.basename(p)} is an image${dim ? ` (${dim.w}x${dim.h})` : ""} (${mime}, ${Math.round(st.size / 1024)}KB). Use read_img — it downsizes the image for the model automatically and returns it as a real image block.`);
			}
			if (st.size > 2 * 1024 * 1024) throw new Error("file too large (>2MB): " + p);
			const lines = fs.readFileSync(p, "utf8").split("\n");
			const off = Math.max(0, Number(params.offset || 1) - 1);
			const lim = Math.max(1, Math.min(2000, Number(params.limit || 400)));
			const slice = lines.slice(off, off + lim).map((l, i) => `${off + i + 1}| ${l}`).join("\n");
			return { content: [{ type: "text", text: `${p} (${lines.length} lines)\n${slice}${off + lim < lines.length ? "\n... (more lines; use offset)" : ""}` }] };
		},
	},
	{
		name: "read_img", label: "Read image", source: "builtin",
		description: "Read an IMAGE file the right way: downscaled (longest edge <= 1568px, or PI_WEB_READ_IMG_MAX_EDGE; disable with PI_WEB_READ_IMG=0 or resize:false) and returned as an actual image so the model's vision encoder sees it — never as base64 TEXT. Prefer this over read_file for png/jpg/jpeg/gif/webp/bmp; an 800KB photo otherwise costs ~120k tokens. Uses photon-node WASM (the same decoder pi-coding-agent bundles); no Python, no OS tools. Parameters: path (required), maxEdge, quality (JPEG, default 80), resize (optional bool).",
		parameters: { type: "object", properties: { path: { type: "string", description: "image path (absolute or workspace-relative)" }, maxEdge: { type: "number", description: "longest edge in px (env PI_WEB_READ_IMG_MAX_EDGE overrides the default 1568)" }, quality: { type: "number", description: "JPEG quality 1-100, default 80" }, resize: { type: "boolean", description: "false keeps the original bytes (env PI_WEB_READ_IMG=0 disables resizing globally); default true" } }, required: ["path"] },
		async execute(_id, params) {
			const p = assertInsideRoots(params.path, { mustExist: true });
			const st = fs.statSync(p);
			if (st.size > 64 * 1024 * 1024) throw new Error("image too large (>64MB): " + p);
			const maxEdge = Number(params.maxEdge) > 0 ? Math.max(128, Math.min(4096, Number(params.maxEdge))) : undefined; // undefined → env PI_WEB_READ_IMG_MAX_EDGE → 1568
			const r = await readImageForModel(p, { maxEdge, quality: Math.max(1, Math.min(100, Number(params.quality) || 80)), resize: params.resize === undefined ? undefined : !!params.resize });
			return {
				content: [
					{ type: "image", data: r.base64, mimeType: r.mimeType },
					{ type: "text", text: `${path.basename(p)} — ${r.width}x${r.height}px, ${(r.resizedBytes / 1024).toFixed(0)}KB (original ${(r.originalBytes / 1024).toFixed(0)}KB, ${r.method}${r.width ? `, ~${r.tokens} tokens` : ""})` },
				],
				details: { width: r.width, height: r.height, method: r.method, bytes: r.resizedBytes },
			};
		},
	},
	{
		name: "write_file", label: "Write file", source: "builtin",
		description: "Create or overwrite a text file in the local pi workspace. Parent dirs are created automatically (createDirs defaults to true). For existing files prefer the edit tool.",
		parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, createDirs: { type: "boolean", description: "create missing parent directories (default true)" } }, required: ["path", "content"] },
		async execute(_id, params, signal) {
			const p = assertInsideRoots(params.path);
			const content = String(params.content ?? "");
			if (Buffer.byteLength(content) > 2 * 1024 * 1024) throw new Error("content too large (>2MB)");
			return await withFileMutationQueue(p, async () => {
				if (params.createDirs === true && !fs.existsSync(path.dirname(p))) fs.mkdirSync(path.dirname(p), { recursive: true });
				try {
					fs.writeFileSync(p, content, "utf8");
				} catch (err) {
					if (String(err?.message || err).includes("ENOENT")) throw new Error(`Parent directory missing: ${path.dirname(p)}. Retry with createDirs:true.`);
					throw err;
				}
				return { content: [{ type: "text", text: `wrote ${Buffer.byteLength(content)} bytes to ${p} (prefer edit for existing files)` }] };
			});
		},
	},
	{
		name: "edit", label: "edit", source: "builtin",
		// Port of pi-coding-agent dist/core/tools/edit.js + edit-diff.js + file-mutation-queue.js:
		// multi-edit per call (each edit matched against the ORIGINAL file, non-overlapping),
		// uniqueness validation, fuzzy-match fallback (trailing-ws/quotes/dashes normalization
		// with unchanged-line preservation), BOM strip/restore, CRLF preserve, no-op rejection,
		// per-file mutation queue, diff details via jsdiff.
		description: "Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. Copy oldText VERBATIM from read_file output (never include line-number prefixes); include 3+ unique surrounding lines; keep the file's indentation. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.",
		parameters: { type: "object", properties: { path: { type: "string", description: "Path to the file to edit (relative or absolute)" }, edits: { type: "array", description: "One or more targeted replacements. Each edit is matched against the original file, not incrementally.", items: { type: "object", properties: { oldText: { type: "string", description: "Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call." }, newText: { type: "string", description: "Replacement text for this targeted edit." } }, required: ["oldText", "newText"] } } }, required: ["path", "edits"] },
		async execute(_id, params, signal) {
			// prepareEditArguments — hardened 2026-10-21 (the maintainer's own live
			// failures while using this very tool): recover the malformed shapes
			// models/agents actually send. Every recovery is reported in the result.
			const repairNotes = [];
			const args = { path: params.path, edits: params.edits };
			// path aliases at the TOP level ("path: must have required properties path")
			if (args.path === undefined || args.path === null || String(args.path).trim() === "") {
				for (const k of ["file", "file_path", "filePath"]) {
					if (typeof params[k] === "string" && params[k].trim()) { args.path = params[k]; repairNotes.push(`path was missing — recovered from params.${k}`); break; }
				}
			}
			// path sent as an object {path: "..."} — unwrap
			if (args.path && typeof args.path === "object" && typeof args.path.path === "string") {
				args.path = args.path.path;
				repairNotes.push("path was an object — unwrapped .path");
			}
			// edits: unwrap JSON strings repeatedly (single- AND double-encoded)
			let unwrapGuard = 0;
			while (typeof args.edits === "string" && unwrapGuard++ < 4) {
				let parsed;
				try { parsed = JSON.parse(args.edits); } catch { break; }
				if (typeof parsed === "string") { args.edits = parsed; continue; } // deeper encoding — unwrap again
				if (Array.isArray(parsed)) { args.edits = parsed; repairNotes.push("edits was a JSON string — parsed"); continue; }
				if (parsed && typeof parsed === "object") {
					if (Array.isArray(parsed.edits)) {
						if ((args.path === undefined || args.path === null || String(args.path).trim() === "") && typeof parsed.path === "string") { args.path = parsed.path; repairNotes.push("path was missing — recovered from the edits-string wrapper"); }
						args.edits = parsed.edits;
						repairNotes.push("edits was a double-encoded JSON string — unwrapped {edits}");
						continue;
					}
					if (parsed.oldText !== undefined || parsed.old_string !== undefined) { args.edits = [parsed]; repairNotes.push("edits was a JSON string — parsed to a single object"); continue; }
				}
				break; // parsed to a scalar — handled by the entries step below
			}
			// edits: single object → one-element array
			if (args.edits && typeof args.edits === "object" && !Array.isArray(args.edits) && (args.edits.oldText !== undefined || args.edits.old_string !== undefined)) {
				args.edits = [args.edits];
			}
			if (params.oldText !== undefined && params.newText !== undefined) {
				args.edits = [...(Array.isArray(args.edits) ? args.edits : []), { oldText: params.oldText, newText: params.newText }];
			}
			if (!Array.isArray(args.edits) || args.edits.length === 0) {
				throw new Error('Edit tool input is invalid. Call as {"path": "<file>", "edits": [{"oldText": "exact existing text", "newText": "replacement"}]}. Accepted shapes for `edits`: array, single object, JSON string, or the legacy flat {oldText, newText} directly on params.');
			}
			// robustness (user report: edit calls failing with missing path): models
			// sometimes omit the top-level path and nest it inside edits[] — recover
			// from edits[].path, then strip stray keys so entries carry ONLY
			// oldText/newText. A still-missing path fails with the exact call shape.
			if (args.path === undefined || args.path === null || String(args.path).trim() === "") {
				const pathKeys = ["path", "file", "file_path", "filePath"];
				const nested = (Array.isArray(args.edits) ? args.edits : []).find((e) => e && typeof e === "object" && pathKeys.some((k) => typeof e[k] === "string" && e[k].trim()));
				if (nested) args.path = String(nested.path ?? nested.file ?? nested.file_path ?? nested.filePath);
			}
			if (args.path === undefined || args.path === null || String(args.path).trim() === "") {
				throw new Error('Edit tool: missing `path`. Call as {"path": "<file>", "edits": [{"oldText": "...", "newText": "..."}]} — path is a TOP-LEVEL string, never inside edits[].');
			}
			if (Array.isArray(args.edits)) {
				const recoveredPaths = new Set(args.edits.filter((e) => e && typeof e === "object").map((e) => String(e.path ?? e.file ?? e.file_path ?? e.filePath ?? "")).filter(Boolean));
				if (recoveredPaths.size > 1) {
					throw new Error(`Edit tool: edits[] entries carry ${recoveredPaths.size} DIFFERENT paths (${[...recoveredPaths].join(", ")}) — one edit call edits ONE file. Split into separate calls.`);
				}
				args.edits = args.edits.map((e, i) => {
					if (typeof e === "string") {
						// edits[i] as a JSON string ("edits.0: must be object") or a bare old-text string
						let handled = false;
						try {
							const parsed = JSON.parse(e);
							if (parsed && typeof parsed === "object" && (parsed.oldText !== undefined || parsed.newText !== undefined || parsed.old_string !== undefined)) {
								repairNotes.push(`edits[${i}] was a JSON string — parsed to an object`);
								e = parsed;
								handled = true;
							}
						} catch { /* not JSON */ }
						if (!handled) {
							if (e.length > 0) repairNotes.push(`edits[${i}] was a bare string — treated as oldText with an empty replacement (deletion)`);
							e = { oldText: e, newText: "" };
						}
					} else if (typeof e === "number" || typeof e === "boolean") {
						repairNotes.push(`edits[${i}] was a ${typeof e} — treated as oldText with an empty replacement (deletion)`);
						e = { oldText: String(e), newText: "" };
					}
					if (!e || typeof e !== "object") return e;
					// alias normalization (grok r1): other tools' schemas leak into calls
					const oldText = e.oldText ?? e.old_string ?? e.oldtext;
					const newText = e.newText ?? e.new_string ?? e.newtext;
					const { path: _p, file: _f, file_path: _fp, filePath: _fp2, old_string: _os, new_string: _ns, ...rest } = e;
					return { ...rest, oldText, newText };
				});
			}
			// early actionable validation (before the file is even read): empty/missing
			// oldText cannot be matched — say so with the fix instead of a bare length error
			for (let i = 0; i < args.edits.length; i++) {
				const e = args.edits[i];
				if (!e || typeof e !== "object") throw new Error(`Edit tool: edits[${i}] must be an object {oldText, newText} (got ${e === null ? "null" : typeof e}).`);
				if (typeof e.oldText !== "string" || e.oldText.length === 0) {
					throw new Error(`Edit tool: edits[${i}].oldText must be a non-empty verbatim excerpt of the file (got ${e.oldText === undefined ? "undefined" : JSON.stringify(e.oldText)}). An empty oldText cannot be matched — to prepend, include the first existing line in oldText and repeat it in newText; to create a file, use write_file.`);
				}
			}
			const repairPrefix = repairNotes.length ? "Repaired malformed call:\n" + repairNotes.map((n) => "- " + n).join("\n") + "\n\n" : "";
			const p = assertInsideRoots(args.path, { mustExist: true });
			const st = fs.statSync(p);
			if (st.size > 10 * 1024 * 1024) throw new Error("file too large (>10MB): " + p);
			return await withFileMutationQueue(p, async () => {
				const throwIfAborted = () => { if (signal?.aborted) throw new Error("Operation aborted"); };
				throwIfAborted();
				const rawContent = fs.readFileSync(p, "utf8");
				throwIfAborted();
				// strip BOM before matching — the model never includes an invisible BOM in oldText
				const bom = rawContent.startsWith("\uFEFF") ? "\uFEFF" : "";
				const content = rawContent.slice(bom.length);
				const originalEnding = detectLineEnding(content);
				const normalizedContent = normalizeToLF(content);
				// Candidate match forms: the model's args may be mis-escaped through the JSON
				// layers (Windows paths → \n corruption, double-escaped \\n) or carry read_file
				// line-number prefixes. Try as-is first, then each repair form (every form still
				// requires unique, non-overlapping matches).
				const collapseBackslashes = (x) => x.replace(/\\{2,}/g, "\\");
				const baseEdits = args.edits.map((e) => ({ oldText: String(e?.oldText ?? "").replace(ZW_CHARS, ""), newText: String(e?.newText ?? "").replace(ZW_CHARS, "") }));
				const forms = [{ oldText: baseEdits.map((e) => e.oldText), newText: baseEdits.map((e) => e.newText), label: "as-is" }];
				forms.push({ oldText: baseEdits.map((e) => stripLineNumberPrefixes(e.oldText)), newText: baseEdits.map((e) => stripLineNumberPrefixes(e.newText)), label: "line-numbers-stripped" });
				forms.push({ oldText: baseEdits.map((e) => collapseBackslashes(e.oldText)), newText: baseEdits.map((e) => collapseBackslashes(e.newText)), label: "backslashes-collapsed" });
				forms.push({ oldText: baseEdits.map((e) => collapseBackslashes(stripLineNumberPrefixes(e.oldText))), newText: baseEdits.map((e) => collapseBackslashes(stripLineNumberPrefixes(e.newText))), label: "line-num+collapse" });
				let applied = null;
				const attempts = [];
				for (const form of forms) {
					try {
						applied = applyEditsToNormalizedContent(normalizedContent, form.oldText.map((o, i) => ({ oldText: o, newText: form.newText[i] })), args.path);
						applied.form = form.label;
						break;
					} catch (err) { attempts.push(form.label + ": " + err.message); applied = null; }
				}
				// LINE-LEVEL fuzzy pass (grok design): after exact + pi-fuzzy fail — trim both
				// ends per line, sliding window, uniqueness in trimmed space (reject-and-list),
				// INDENT REBASE (file's indent wins, relative delta from model newText kept).
				// Gated: skipped for single short lines (brace/short-token collisions).
				if (!applied && args.edits.length >= 1) {
					try {
						const fileLinesAll = normalizedContent.split("\n");
						const norm = (x) => normalizeForFuzzyMatch(x).replace(ZW_CHARS, "").trim();
						const fileTrim = fileLinesAll.map(norm);
						const plan = [];
						for (let i = 0; i < args.edits.length; i++) {
							const oldLines = collapseBackslashes(stripLineNumberPrefixes(baseEdits[i].oldText)).split("\n").map(norm);
							if (oldLines.length < 2 && oldLines.join("").length < 20) throw new Error("too short for line-fuzzy");
							const hits = [];
							for (let st2 = 0; st2 + oldLines.length <= fileTrim.length; st2++) {
								let ok = true;
								for (let j = 0; j < oldLines.length; j++) if (fileTrim[st2 + j] !== oldLines[j]) { ok = false; break; }
								if (ok) hits.push(st2);
							}
							if (hits.length !== 1) throw new Error(hits.length === 0 ? "no trimmed-line match" : "ambiguous: matches at lines " + hits.map((h) => h + 1).join(", "));
							plan.push({ editIndex: i, lineIndex: hits[0], oldText: baseEdits[i].oldText, newText: baseEdits[i].newText });
						}
						plan.sort((a, b) => a.lineIndex - b.lineIndex);
						for (let i = 1; i < plan.length; i++) {
							const prevEnd = plan[i - 1].lineIndex + plan[i - 1].oldText.split("\n").length;
							if (prevEnd > plan[i].lineIndex) throw new Error("overlapping line-fuzzy matches — merge the edits");
						}
						// apply bottom-up with indent rebase (file's indent wins, relative delta kept)
						const outLines = [...fileLinesAll];
						// leadW: tab = 4 spaces — replace(/\t/g) NOT replace("\\t"): the string form
						// replaced only the FIRST tab, so multi-tab indents undercounted (3 tabs = 6,
						// not 12) and nested blocks collapsed onto the anchor depth with SPACE padding
						// (edit-vs-splice.md repro, fixed 2026-10-23)
						const leadW = (l) => { const m = l.match(/^[ \t]*/); return m ? m[0].replace(/\t/g, "    ").length : 0; };
						for (const step of [...plan].reverse()) {
							const oldN = step.oldText.split("\n").length;
							const newLines = step.newText.split("\n");
							const fileBase = (outLines[step.lineIndex].match(/^[ \t]*/) || [""])[0];
							const firstNonEmpty = newLines.find((l) => l.trim().length > 0) || "";
							const newBase = (firstNonEmpty.match(/^[ \t]*/) || [""])[0];
							const usesTabs = fileBase.includes("\t");
							const rebased = newLines.map((l) => {
								if (l.trim().length === 0) return ""; // empty lines stay empty (not padded)
								const rel = Math.max(0, leadW(l) - leadW(newBase));
								const pad = usesTabs ? "\t".repeat(Math.floor(rel / 4)) + " ".repeat(rel % 4) : " ".repeat(rel);
								return fileBase + pad + l.trim();
							});
							outLines.splice(step.lineIndex, oldN, ...rebased);
						}
						const newContent2 = outLines.join("\n");
						if (newContent2 === normalizedContent) throw new Error("line-fuzzy produced identical content");
						applied = { baseContent: normalizedContent, newContent: newContent2, form: "line-fuzzy" };
					} catch (err) { attempts.push("line-fuzzy: " + err.message); }
				}
				if (!applied) {
					// error with a copy-pasteable excerpt (read_file format) + whitespace viz
					const firstLine = (baseEdits[0]?.oldText || "").split("\n").map((l) => l.trim()).find((l) => l.length > 0) || "";
					const fileTrim2 = normalizedContent.split("\n").map((l) => normalizeForFuzzyMatch(l).replace(ZW_CHARS, "").trim());
					const anchor = firstLine.length > 3 ? fileTrim2.indexOf(firstLine) : -1;
					let excerpt = "";
					{
						const allLines = normalizedContent.split("\n");
						if (anchor === -1) {
							excerpt = allLines.slice(0, Math.min(12, allLines.length)).map((l, i) => (i + 1) + "| " + l).join("\n");
							if (allLines.length > 12) excerpt += "\n... (" + (allLines.length - 12) + " more lines)";
						} else {
							const s2 = Math.max(0, anchor - 2);
							excerpt = allLines.slice(s2, s2 + 12).map((l, i) => (s2 + i + 1) + "| " + l).join("\n");
						}
					}
					const viz = (baseEdits[0]?.oldText || "").split("\n")[0].replace(/ /g, "\u00b7").replace(/\t/g, "\u2192");
					throw new Error(repairPrefix + "Could not apply edit to " + args.path + ". Attempts:\n" + attempts.map((a) => "- " + a).join("\n") + "\n\nFirst oldText line (whitespace visualized): " + viz + (excerpt ? "\n\nFile excerpt near a possible anchor:\n" + excerpt + "\n" : "") + "\nCopy oldText VERBATIM from read_file output (no line-number prefixes), keep the file's indentation, and include 3+ unique surrounding lines.");
				}
				throwIfAborted();
				fs.writeFileSync(p, bom + restoreLineEndings(applied.newContent, originalEnding), "utf8");
				throwIfAborted();
				const diffResult = generateDiffString(applied.baseContent, applied.newContent);
				return { content: [{ type: "text", text: repairPrefix + "Successfully replaced " + args.edits.length + " block(s) in " + args.path + " (match: " + applied.form + ").\n" + diffResult.diff }], details: { diff: diffResult.diff, patch: generateUnifiedPatch(args.path, applied.baseContent, applied.newContent), firstChangedLine: diffResult.firstChangedLine, matchForm: applied.form } };
			});
		},
	},
	// NOTE: no `ls` builtin — bash covers directory listing (mirrors pi's default
	// tool set: read/bash/edit/write; grok r2: an unadvertised-but-registered tool
	// gets used WITHOUT steering, the worst quadrant)
	{
		name: "fetch", label: "Fetch", source: "builtin",
		// Server-side web fetch (2026-10-22). HTML → clean markdown via the VENDORED
		// boilerplate stripper (lib/hp2.mjs ← ws/boilerplate-htmlparser2 prototype:
		// per-domain content selection, token-matched chrome dropping, code fences;
		// htmlparser2 stack ~230KB — no jsdom/DOMPurify [linkedom silently no-ops],
		// no html2markdown.exe). GET only; SSRF-guarded with the LLM proxy's exact
		// machinery: proxyTargetBlocked hostname check + llmAgent's proxyLookup
		// depth-2 resolved-address validation + manual redirect loop re-validating
		// EVERY hop (redirect:"follow" would hop unvalidated). Inline output = HEAD
		// of the document (bash keeps the TAIL: command output matters at the end,
		// web content at the top); large results are SPILLED to data/tmp/fetch/*.md so
		// rg/read_file can extract details — workspace-rooted, not tmpdir.
		description: "Fetch an http(s) URL from the server (GET only) and return readable markdown. HTML is boilerplate-stripped (nav/ads dropped, links/tables/code fences kept, per-site rules); JSON/text returned verbatim; raw:true skips conversion. Loopback/private/link-local targets and non-http(s) schemes are blocked (also per redirect hop). Inline output is capped at 50KB; LARGER RESULTS ARE SAVED to data/tmp/fetch/<slug>.md — use rg or read_file on the returned path to extract sections. Body cap 3MB, default timeout 20s (max 60).",
		parameters: { type: "object", properties: { url: { type: "string", description: "absolute http(s) URL" }, raw: { type: "boolean", description: "return the raw body without HTML→markdown conversion" }, timeout: { type: "number", description: "seconds (default 20, max 60)" } }, required: ["url"] },
		async execute(_id, params, signal) {
			const t0 = Date.now();
			let parsed;
			try { parsed = new URL(String(params.url || "")); } catch { throw new Error(`invalid url: ${params.url}`); }
			if (!["http:", "https:"].includes(parsed.protocol)) throw new Error(`blocked protocol: ${parsed.protocol} (http/https only)`);
			if (proxyTargetBlocked(parsed.hostname)) throw new Error(`blocked fetch target (private/loopback/link-local): ${parsed.hostname}`);
			const toSec = Math.min(60, Math.max(1, Number(params.timeout) || 20));
			const ac = new AbortController();
			const timer = setTimeout(() => ac.abort(new Error(`timeout`)), toSec * 1000);
			const onAbort = () => ac.abort(new Error("aborted"));
			if (signal?.aborted) onAbort(); else signal?.addEventListener("abort", onAbort, { once: true });
			try {
				let init = {
					method: "GET", redirect: "manual", dispatcher: llmAgent, signal: ac.signal,
					headers: {
						"user-agent": "pi-web-agent-fetch/1.0 (+local agent tool)",
						"accept": "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8",
						"accept-language": "en,*;q=0.5",
					},
				};
				let currentUrl = parsed.toString();
				let upstream = null;
				for (let hop = 0; hop < 6; hop++) {
					try { upstream = await undiciFetch(currentUrl, init); }
					catch (err) {
						if (signal?.aborted) throw new Error("aborted");
						const reason = ac.signal.reason?.message || err?.cause?.message || err?.message || String(err);
						if (/timeout/.test(reason)) throw new Error(`fetch timed out after ${toSec}s: ${currentUrl}`);
						if (/blocked/.test(reason)) throw new Error(reason); // proxyLookup depth-2 rejection
						throw new Error(`fetch failed: ${err?.cause?.message || err?.message || err}`);
					}
					const loc = upstream.status >= 300 && upstream.status < 400 ? upstream.headers.get("location") : null;
					if (!loc) break;
					if (hop === 5) throw new Error("too many redirects (5)");
					let next; try { next = new URL(loc, currentUrl); } catch { throw new Error(`bad redirect location: ${loc}`); }
					if (!["http:", "https:"].includes(next.protocol)) throw new Error(`blocked redirect protocol: ${next.protocol}`);
					if (proxyTargetBlocked(next.hostname)) throw new Error(`blocked redirect target (private/loopback/link-local): ${next.hostname}`);
					try { await upstream.body?.cancel(); } catch { /* noop */ }
					currentUrl = next.toString();
				}
				// capped body read (3MB) — hostile huge bodies must not balloon memory
				const MAX_BODY = 3 * 1024 * 1024;
				const chunks = []; let size = 0; let bodyTruncated = false;
				try {
					for await (const chunk of upstream.body) {
						const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
						if (size + buf.length > MAX_BODY) { bodyTruncated = true; try { await upstream.body.cancel(); } catch { /* noop */ } break; }
						size += buf.length; chunks.push(buf);
					}
				} catch (err) {
					// ALWAYS propagate: a stream error/timeout/abort AFTER the first chunk
					// must not masquerade as a successful fetch (commit-review: the old
					// `if (!chunks.length) throw` swallowed mid-body failures and returned
					// unmarked partial content). The 3MB limit path is separate — it breaks
					// out of the loop and marks bodyTruncated instead of throwing.
					if (signal?.aborted) throw new Error("aborted");
					if (ac.signal.aborted) throw new Error(`fetch timed out after ${toSec}s: ${currentUrl}`);
					throw new Error(`body read failed after ${size} bytes: ${err?.message || err}`);
				}
				const body = Buffer.concat(chunks).toString("utf8");
				const ct = (upstream.headers.get("content-type") || "").toLowerCase();
				const looksHtml = /html|xml/.test(ct) || (!ct && /^\s*</.test(body));
				let out = "", mode = "text";
				if (looksHtml && params.raw !== true) {
					mode = "markdown";
					const stripped = stripBoilerplate(body, { url: currentUrl });
					out = (stripped.title ? `${stripped.title}\n\n` : "") + stripped.markdown;
					if (!out.trim()) { mode = "raw (strip empty)"; out = body; } // stripper found nothing → fall back to raw body
				} else out = body;
				// SPILL: full result to data/tmp/fetch/ (a scratch dir under the server's
				// data dir — workspace-rooted so rg/read_file can grep it) whenever the
				// inline head had to be cut; prune files older than 7 days so the dir
				// stays bounded. Slugged hostname+path, collision-safe timestamp suffix.
				const INLINE_MAX = 50 * 1024;
				const notes = [];
				let spillPath = null;
				if (out.length > INLINE_MAX || bodyTruncated) {
					try {
						const dir = path.join(DATA_DIR, "tmp", "fetch");
						fs.mkdirSync(dir, { recursive: true });
						for (const f of fs.readdirSync(dir)) { // 7-day prune
							try { if (Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 7 * 86400_000) fs.unlinkSync(path.join(dir, f)); } catch { /* raced */ }
						}
						let u2; try { u2 = new URL(currentUrl); } catch { u2 = parsed; } // currentUrl is a STRING in the loop
						const slug = `${u2.hostname}${u2.pathname}`.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "fetch";
						spillPath = path.join(dir, `${slug}-${Date.now().toString(36)}.md`);
						fs.writeFileSync(spillPath, out);
						notes.push(`\n[full result (${out.length} chars) saved to ${spillPath} — use rg/read_file on it to extract sections]`);
					} catch (err) { notes.push(`\n[spill failed: ${err?.message || err}]`); }
				}
				const head = out.length > INLINE_MAX ? out.slice(0, INLINE_MAX) : out;
				if (head.length < out.length) notes.push(`\n[showing first 50KB of ${out.length} chars]`);
				if (bodyTruncated) notes.push(`\n[body truncated at 3MB]`);
				const summary = `fetch ${currentUrl} → ${upstream.status} ${upstream.statusText || ""} · ${ct || "unknown type"} · ${size} bytes · mode ${mode} · ${Date.now() - t0}ms`;
				return { content: [{ type: "text", text: `${summary}\n\n${head}${notes.join("")}` }], details: { status: upstream.status, bytes: size, mode, spillPath } };
			} finally {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			}
		},
	},
	...(BASH_ENABLED ? [{
		name: "bash", label: "Bash", source: "builtin",
		description: "Execute a bash command in the workspace. Returns stdout and stderr. Output is truncated to the last 2000 lines or 50KB (whichever is hit first); if truncated, full output is saved to a temp file and its path is returned. fd/rg are on PATH. Optional timeout in seconds (default none, web cap 600s).",
		parameters: { type: "object", properties: { command: { type: "string", description: "bash command to execute" }, timeout: { type: "number", description: "timeout in seconds (optional)" } }, required: ["command"] },
		// Mirrors pi-coding-agent dist/core/tools/bash.js + utils (shell.js, child-process.js,
		// truncate.js, output-accumulator.js): Git Bash on Windows (ProgramFiles → where, skip
		// legacy WSL bash; cmd.exe fallback so the tool still exists without Git), PATH prepend
		// of PI bin dir (fd/rg), System32 taskkill process-tree kill, exit+pipe-idle wait so
		// detached descendants don't hang us or lose their tail output (pi#5303), tail-truncate
		// last 2000 lines / 50KB with full-output temp spill, control-char sanitization.
		async execute(_id, params, signal, onUpdate) {
			const cmd = String(params.command || "");
			const toMs = (s) => { const n = Number(s); if (!Number.isFinite(n) || n <= 0) throw new Error("Invalid timeout: must be a positive number of seconds"); return Math.min(n, 600) * 1000; }; // server-side clamp: web cap 600s regardless of client
			const timeoutMs = params.timeout !== undefined ? toMs(params.timeout) : undefined;
			// bash location is a verified constant (BASH_PATH) — no runtime discovery
			if (!fs.existsSync(BASH_PATH)) throw new Error("bash not found at " + BASH_PATH + " — set PI_WEB_BASH_SHELL");
			const child = spawn(BASH_PATH, ["-c", cmd], { cwd: WORKSPACE_DIR, env: getShellEnv(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
			// Two independent sinks for one data stream, neither lying about completeness:
			//  - spill file: RAW BYTES streamed unconditionally (full capture, no decode issue)
			//  - inline tail: StringDecoder ring (last 256KB decoded — decoder carries
			//    multi-byte sequences across chunk boundaries)
			const decoder = new StringDecoder("utf8");
			let tail = "", spillBytes = 0, finished = false;
			const TAIL_KEEP = 256 * 1024, SPILL_MAX = 256 * 1024 * 1024;
			const spillPath = path.join(os.tmpdir(), `pi-web-bash-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`);
			let spill = fs.createWriteStream(spillPath, { flags: "w" });
			spill.on("error", () => { spill = null; }); // spill best-effort, never fatal
			let lastPartial = 0;
			const pushPartial = (force) => {
				if (!onUpdate) return;
				const now = Date.now();
				if (!force && now - lastPartial < 250) return;
				lastPartial = now;
				const snap = truncateTail(sanitizeOutput(tail), 100, 16 * 1024); // partials: harder cap than the final result
				try { onUpdate({ content: [{ type: "text", text: snap.text || "(running...)" }], details: { partial: true } }); } catch { /* loop errors must not kill the tool */ }
			};
			const append = (buf) => {
				if (spill && spillBytes < SPILL_MAX) { try { spill.write(buf); spillBytes += buf.length; } catch {} }
				tail += decoder.write(buf);
				if (tail.length > TAIL_KEEP) tail = tail.slice(-TAIL_KEEP);
				pushPartial(false); // throttled 250ms; first byte flushes via force below
			};
			child.stdout?.on("data", append);
			child.stderr?.on("data", append);
			if (onUpdate) setTimeout(() => pushPartial(true), 0); // first-byte flush
			let timedOut = false;
			let timeoutHandle;
			const killTree = () => { if (child.pid) killProcessTree(child.pid); };
			const onAbort = () => killTree();
			if (signal?.aborted) onAbort(); else signal?.addEventListener("abort", onAbort, { once: true });
			if (timeoutMs !== undefined) timeoutHandle = setTimeout(() => { if (finished) return; timedOut = true; killTree(); }, timeoutMs);
			const { code: exitCode, err: spawnErr } = await waitForChildProcess(child, () => { finished = true; });
			pushPartial(true); // final partial flush before the result frame
			signal?.removeEventListener("abort", onAbort);
			clearTimeout(timeoutHandle);
			await new Promise((r) => (spill ? spill.end(() => r()) : r())); // flush spill before referencing/deleting
			const sanitized = sanitizeOutput(tail);
			const truncated = truncateTail(sanitized, 2000, 50 * 1024);
			if (!truncated.truncated && spill) { try { fs.unlinkSync(spillPath); } catch {} } // complete inline → no spill needed
			const spilledNote = truncated.truncated && spillPath ? `\n${truncated.note}` : truncated.truncated ? "\n[Full output spill unavailable]" : "";
			const aborted = signal?.aborted;
			if (timedOut || aborted) {
				// pi appends partial output to the timeout/abort error (appendStatus) and
				// surfaces thrown tool errors with isError: true — mirror both
				const text = `${truncated.text}${spilledNote}\n\n${timedOut ? `Command timed out after ${params.timeout} seconds` : "Command aborted"}`.trim();
				return { isError: true, content: [{ type: "text", text }] };
			}
			if (spawnErr) {
				return { isError: true, content: [{ type: "text", text: `bash failed to spawn: ${spawnErr}` }] };
			}
			const code = exitCode ?? 1;
			const text = `${truncated.text || "(no output)"}${spilledNote}`.replace(/^\n+/, "");
			return { content: [{ type: "text", text: `cwd: ${WORKSPACE_DIR}\n${text}\nexit ${code}` }], details: { exitCode: code } };
		},
	}] : []),
];

// Link the minimal packaged resolver tree into the extension stage. ESM resolution
// then works for user extensions without a source checkout.
function stageRuntimeModules() {
	if (!fs.existsSync(RUNTIME_MODULES)) return;
	const stageModules = path.join(EXT_STAGE, "node_modules");
	const link = (source, destination) => {
		try { fs.lstatSync(destination); return; } catch { /* new package */ }
		fs.mkdirSync(path.dirname(destination), { recursive: true });
		try { fs.symlinkSync(source, destination, process.platform === "win32" ? "junction" : "dir"); }
		catch { fs.cpSync(source, destination, { recursive: true, dereference: true }); }
	};
	for (const entry of fs.readdirSync(RUNTIME_MODULES)) {
		const source = path.join(RUNTIME_MODULES, entry);
		if (entry.startsWith("@")) {
			for (const pkg of fs.readdirSync(source)) {
				if (entry === "@earendil-works" && pkg === "pi-coding-agent") continue; // keep our small shim
				link(path.join(source, pkg), path.join(stageModules, entry, pkg));
			}
		} else {
			link(source, path.join(stageModules, entry));
		}
	}
}

// extension loading: stage .pi/extensions into data/ext-loader (which carries a
// node_modules shim for @earendil-works/pi-coding-agent), then dynamic-import.
const extensionTools = [];
const extensionErrors = [];
let extReloadNonce = 0; // cache-busts ESM imports so a hot reload picks up edited extension files
let extReloadBusy = false; // one reload at a time
const execAudit = []; // last 50 tool invocations (timestamp/tool/params) — see /api/debug/state
async function loadPiExtensions() {
	extReloadNonce++;
	extensionErrors.length = 0; // fresh error list per load (reload endpoint reports it verbatim)
	try { fs.rmSync(EXT_STAGE, { recursive: true, force: true }); } catch {}
	fs.mkdirSync(path.join(EXT_STAGE, "node_modules", "@earendil-works", "pi-coding-agent"), { recursive: true });
	fs.mkdirSync(path.join(EXT_STAGE, "extensions"), { recursive: true });
	fs.writeFileSync(path.join(EXT_STAGE, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module", main: "index.mjs" }));
	fs.writeFileSync(path.join(EXT_STAGE, "node_modules", "@earendil-works", "pi-coding-agent", "index.mjs"),
		"// shim: extensions only need defineTool at runtime (types are erased);\n" +
		"// everything else comes through the pi-object Proxy in the loader.\n" +
		"export const defineTool = (t) => t;\n" +
		"export const createAgentTool = (t) => t;\n");
	try { stageRuntimeModules(); } catch (err) { extensionErrors.push(`runtime modules: ${err?.message || err}`); console.warn(`[ext] runtime package staging failed: ${err?.message || err}`); }
	let staged = [];
	try { staged = fs.readdirSync(path.join(AGENT_DIR, "extensions")).filter((f) => f.endsWith(".ts") || f.endsWith(".js")); } catch { /* no extensions dir */ }
	for (const f of staged) {
		try { fs.copyFileSync(path.join(AGENT_DIR, "extensions", f), path.join(EXT_STAGE, "extensions", f)); } catch (err) { extensionErrors.push(`${f}: copy failed: ${err.message}`); }
	}
	// REGISTRY SWAP (2026-12-22 review, verified): the old code APPENDED to extensionTools on
	// every load — after a reload .find() kept executing the FIRST (stale) tool forever, a
	// deleted extension stayed live, and a failed init left its half-registered tools behind.
	// Build the registry OFF to the side (per-file, so a throw discards that file's tools) and
	// swap atomically at the end — no window with an empty/partial registry, and running
	// sessions keep the toolset they were constructed with.
	const loaded = [];
	for (const f of staged) {
		const fileTools = [];
		try {
			// ?r= nonce: Node's ESM cache keys on the full URL — without it a re-import of the same
		// path returns the FIRST instance and a reload would silently serve stale extension code
		const mod = await import(pathToFileURL(path.join(EXT_STAGE, "extensions", f)).href + "?r=" + extReloadNonce);
			if (typeof mod.default !== "function") throw new Error("no default export function");
			const pi = new Proxy({ registerTool: (t) => fileTools.push({ ...t, _from: f }), cwd: WORKSPACE_DIR, agentDir: AGENT_DIR }, {
				get: (o, k) => {
					if (k in o) return o[k];
					// loud, not silent: an extension calling unimplemented pi.* APIs must
					// not appear to work while skipping logic
					return (...a) => console.warn(`[ext] ${f}: pi.${String(k)}() not implemented in web loader — no-op`);
				},
			});
			await mod.default(pi);
			loaded.push(...fileTools);
			console.log(`[ext] ${f}: ${fileTools.length} tool(s)`);
		} catch (err) {
			extensionErrors.push(`${f}: ${err?.message || err}`);
			console.warn(`[ext] ${f} failed: ${err?.message || err}`);
		}
	}
	extensionTools.length = 0;
	for (const t of loaded) extensionTools.push(t);
}
function normalizeToolResult(r) {
	if (r && Array.isArray(r.content)) return r;
	if (typeof r === "string") return { content: [{ type: "text", text: r }] };
	return { content: [{ type: "text", text: JSON.stringify(r ?? null).slice(0, 100000) }] };
}

// --- workspace file picker (user request: select workspace files, NOT uploads) ---
// Same containment (assertInsideRoots) + same token blanket-gate as the exec bridge.
// Dotfiles are HIDDEN and dotfile path segments REJECTED (grok p7): .pi/ contains
// auth.json (provider API keys) — a human-facing browser must not expose them.
// Paths are returned WORKSPACE-RELATIVE ("/"-separated) — absolute paths leak the
// server layout and made the client breadcrumbs wrong (grok p6/p7).
/** Upload cap for one client-encoded image (the browser already resized it, so this is generous). */
const MAX_IMAGE_UPLOAD = 12 * 1024 * 1024;
const IMAGE_MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp" };
// A configured PI_WS may be a new directory (notably from a packaged .env).
// Create it before realpath instead of failing during server boot.
fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
const WORKSPACE_REAL = fs.realpathSync(WORKSPACE_DIR);
// the system prompt files are browsable in the file viewer (user request:
// "we can see it by file viewer") — ONLY these, nothing else under .pi
const PROMPT_VIEW_FILES = new Set(["web_system.md", "system.md", "append_system.md", "peer_tools_prompt.md"]);
const isPromptViewPath = (p, forListing = false) => {
	try {
		const rel = path.relative(WORKSPACE_REAL, fs.realpathSync(p)).toLowerCase();
		if (rel.startsWith("..")) return false;
		const segs = rel.split(path.sep);
		if (forListing && segs.length === 1 && segs[0] === ".pi") return true; // the dir itself is listable (entries filtered below)
		return segs.length === 2 && segs[0] === ".pi" && PROMPT_VIEW_FILES.has(segs[1]);
	} catch {
		return false;
	}
};
const hasDotSegment = (p) => {
	if (isPromptViewPath(p)) return false; // allowlisted system-prompt files
	if (isPromptViewPath(p, true)) return false; // the .pi dir (listing filters entries)
	const rel = path.relative(WORKSPACE_REAL, fs.realpathSync(p)); // realpath BOTH sides (grok p7)
	if (rel.startsWith("..")) return true; // outside workspace (shouldn't happen post-containment)
	return rel.split(path.sep).some((seg) => seg.startsWith("."));
};
const toRel = (p) => path.relative(WORKSPACE_DIR, p).split(path.sep).join("/");
const stripWs = (msg) => String(msg || "").split(WORKSPACE_DIR).join("~"); // don't leak absolute paths in errors

app.get("/api/ws/files", (c) => {
	try {
		const p = assertInsideRoots(c.req.query("path") || WORKSPACE_DIR, { mustExist: true });
		if (hasDotSegment(p)) return c.json({ error: "access denied: hidden paths are not browsable" }, 403);
		if (!fs.statSync(p).isDirectory()) return c.json({ error: "not a directory" }, 400);
		const inPiDir = path.basename(p).toLowerCase() === ".pi";
		const entries = fs.readdirSync(p, { withFileTypes: true })
			.filter((e) => !e.name.startsWith(".") || (inPiDir && PROMPT_VIEW_FILES.has(e.name.toLowerCase())))
			.map((e) => {
				let size = 0, mtime = 0;
				try { const s = fs.statSync(path.join(p, e.name)); size = s.size; mtime = s.mtimeMs; } catch { /* unreadable entry — still listable */ }
				return { name: e.name, dir: e.isDirectory(), size, mtime };
			})
			.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
		const rel = toRel(p);
		const parentRel = rel ? toRel(path.dirname(p)) : null;
		return c.json({ path: rel, parent: parentRel, workspace: "", entries });
	} catch (err) {
		return c.json({ error: stripWs(err?.message || err) }, 400);
	}
});

app.get("/api/ws/file", (c) => {
	// ALWAYS token-required — file CONTENT is a secrets oracle for anything not
	// dot-prefixed (credentials.csv, id_rsa, .env lookalikes); loopback CSRF /
	// DNS-rebinding is in the threat model, same as /api/exec/tool (grok p7).
	if (!tokenMatches(c.env?.incoming)) {
		return c.json({ error: "unauthorized — workspace file access needs x-pi-web-token (see data/auth-token.txt)" }, 401);
	}
	try {
		const p = assertInsideRoots(c.req.query("path"), { mustExist: true });
		if (hasDotSegment(p)) return c.json({ error: "access denied: hidden paths are not readable" }, 403);
		const st = fs.statSync(p);
		if (!st.isFile()) return c.json({ error: "not a file" }, 400);
		if (st.size > 8 * 1024 * 1024) return c.json({ error: "file too large (>8MB)" }, 400);
		const mime = IMAGE_MIME[path.extname(p).toLowerCase()];
		if (mime) {
			return c.json({ path: toRel(p), kind: "image", mimeType: mime, base64: fs.readFileSync(p).toString("base64"), size: st.size });
		}
		const buf = fs.readFileSync(p);
		if (buf.subarray(0, 8192).includes(0)) return c.json({ error: "binary file (not text, not image)" }, 400); // NUL sniff
		return c.json({ path: toRel(p), kind: "text", content: buf.toString("utf8"), size: st.size });
	} catch (err) {
		return c.json({ error: stripWs(err?.message || err) }, 400);
	}
});

// WORKSPACE SEARCH (user request 2026-10-28: "find for the file viewer"): ripgrep over the
// containment root, argv-only (NEVER bash/exec-bridge — a user query must not reach a shell),
// `--json` (vimgrep is unparseable on Windows paths), .gitignore honored, capped by matches/
// per-file/wall-clock, and the child is killed when the client disconnects. Token-gated like
// /api/ws/file: search RESULTS are a secrets oracle (a hit line is file content).
let rgBinCache;
function rgBin() {
	if (rgBinCache !== undefined) return rgBinCache;
	const cands = [process.env.PI_WEB_RG, path.join(PI_BIN_DIR, "rg.exe"), path.join(PI_BIN_DIR, "rg"), "/usr/bin/rg"];
	rgBinCache = null;
	for (const c of cands) {
		if (!c) continue;
		try { if (fs.statSync(c).isFile()) { rgBinCache = c; break; } } catch { /* try the next candidate */ }
	}
	if (!rgBinCache) rgBinCache = "rg"; // last resort: PATH (spawn reports ENOENT if absent)
	return rgBinCache;
}
app.get("/api/ws/search", (c) => {
	if (!tokenMatches(c.env?.incoming)) {
		return c.json({ error: "unauthorized — workspace search needs x-pi-web-token (see data/auth-token.txt)" }, 401);
	}
	try {
		const q = String(c.req.query("q") ?? "");
		if (!q.trim()) return c.json({ error: "q required" }, 400);
		if (q.length > 200) return c.json({ error: "query too long (200 chars)" }, 400);
		const dir = assertInsideRoots(c.req.query("dir") || WORKSPACE_DIR, { mustExist: true });
		if (hasDotSegment(dir)) return c.json({ error: "access denied: hidden paths are not searchable" }, 403);
		if (!fs.statSync(dir).isDirectory()) return c.json({ error: "not a directory" }, 400);
		const maxPerFile = Math.max(1, Math.min(50, Number(c.req.query("perFile")) || 20));
		const cap = Math.max(1, Math.min(1000, Number(c.req.query("limit")) || 400));
		const started = Date.now();
		return runRgSearch(c, { q, dir, maxPerFile, cap, started });
	} catch (err) {
		return c.json({ error: stripWs(err?.message || err) }, 400);
	}
});

/** One-shot JSON search (the client aborts its fetch to cancel; the child is killed on
 *  abort AND on the wall-clock cap, so a slow tree can never pin a core). */
function runRgSearch(c, { q, dir, maxPerFile, cap, started }) {
	return new Promise((resolve) => {
		const child = spawn(rgBin(), rgArgs(q, { maxPerFile }), { cwd: dir, windowsHide: true });
		let out = "", errOut = "", killed = null, settled = false;
		const finish = (truncatedByKill) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try { child.kill(); } catch { /* already gone */ }
			let parsed;
			try { parsed = parseRgJson(out, { maxPerFile, cap }); } catch (err) { parsed = { files: [], total: 0, truncated: false, errors: [String(err?.message || err)] }; }
			const rel = toRel(dir);
			// rg reports paths relative to its cwd ("ui/chat.tsx", with a "./" prefix when
			// the target is ".") — make every hit WORKSPACE-relative so the client can open
			// it directly (the preview/attach endpoints take workspace paths)
			const clean = (p) => String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");
			const files = parsed.files.map((f) => ({ ...f, path: rel ? `${rel}/${clean(f.path)}` : clean(f.path) }));
			resolve(c.json({
				q, dir: rel, files,
				total: parsed.total,
				truncated: parsed.truncated || !!truncatedByKill,
				elapsedMs: Date.now() - started,
				// rg exits 1 for "no matches" — that is a RESULT, not an error
				error: killed && killed !== "no-match" ? killed : (parsed.errors[0] || undefined),
			}));
		};
		const timer = setTimeout(() => { killed = "search timed out (5s) — showing partial results"; finish(true); }, 5000);
		try { c.req.raw?.signal?.addEventListener("abort", () => finish(true)); } catch { /* adapter without a signal */ }
		child.stdout?.on("data", (b) => {
			out += b.toString("utf8");
			// kill early once the parse budget is spent (a 200MB hit stream is not a UI feature)
			if (out.length > 4 * 1024 * 1024 || (out.match(/"type":"match"/g) || []).length > cap + 40) { killed = "too many matches — showing the first ones"; finish(true); }
		});
		child.stderr?.on("data", (b) => { errOut += b.toString("utf8"); });
		child.on("error", (err) => { killed = err?.code === "ENOENT" ? "ripgrep (rg) is not available on this machine" : String(err?.message || err); finish(false); });
		child.on("close", (code) => {
			if (settled) return;
			// rg exits 1 for "nothing found" — with --json that still emits begin/end/summary
			// events, so `out` is NOT empty; it is a RESULT (0 matches), never an error
			if (code === 1) killed = "no-match";
			else if (code > 1) killed = errOut.trim().split("\n")[0] || `rg exited ${code}`;
			finish(false);
		});
	});
}

app.get("/api/exec/tools", (c) => {
	if (TOKEN) { const t = c.req.header("x-pi-web-token"); if (t !== TOKEN) return c.json({ error: "unauthorized" }, 401); }
	const allow = (process.env.PI_WEB_TOOLS || "").split(",").map((s) => s.trim()).filter(Boolean); // optional per-tool allowlist
	const all = [...builtinTools, ...extensionTools].filter((t) => !allow.length || allow.includes(t.name)).map(({ execute, ...rest }) => ({ stream: rest.name === "bash",
		...rest,
		description: typeof rest.description === "function" ? rest.description() : rest.description,
	}));
	return c.json({ workspace: WORKSPACE_DIR, tools: all, errors: extensionErrors, trust: "extension tools run with full machine trust (same as the pi TUI loading them) — the API token is the trust boundary; narrow with PI_WEB_TOOLS" }, 200, { "Cache-Control": "no-cache" });
});

// hot extension reload (user request 2026-12-21): re-stage + re-import .pi/extensions WITHOUT a
// server restart. The ESM import cache is busted via a ?r= nonce. Reloaded tools apply to NEW
// agent sessions — a running session keeps the toolset it was built with.
app.post("/api/extensions/reload", async (c) => {
	if (!tokenMatches(c.env?.incoming)) return c.json({ error: "unauthorized — x-pi-web-token required" }, 401);
	if (extReloadBusy) return c.json({ error: "reload already in progress" }, 409);
	extReloadBusy = true;
	try {
		await loadPiExtensions();
		return c.json({ ok: true, count: extensionTools.length, tools: extensionTools.map((t) => `${t.name} (${t._from})`), errors: extensionErrors.slice() }, 200, { "Cache-Control": "no-cache" });
	} catch (err) {
		return c.json({ error: String(err?.message || err) }, 500);
	} finally {
		extReloadBusy = false;
	}
});
app.post("/api/exec/tool", async (c) => {
	// ALWAYS token-required — even loopback. A drive-by web page can send simple
	// cross-origin POSTs (no preflight for text/plain) and read nothing back, but
	// execution would still happen server-side; the token header is unforgable
	// cross-origin, which closes that hole. Tool defs (GET) stay loopback-friendly.
	if (!tokenMatches(c.env?.incoming)) {
		return c.json({ error: "unauthorized — tool execution needs x-pi-web-token (see data/auth-token.txt)" }, 401);
	}
	const body = await c.req.json().catch(() => ({}));
	const name = String(body?.tool || "");
	// param coercion (GLM shapes): JSON-string params, null, arrays → object
	let toolParams = body?.params;
	if (typeof toolParams === "string") { try { toolParams = JSON.parse(toolParams); } catch { toolParams = { value: toolParams }; } }
	if (!toolParams || typeof toolParams !== "object" || Array.isArray(toolParams)) toolParams = toolParams ? { value: toolParams } : {};
	const allow = (process.env.PI_WEB_TOOLS || "").split(",").map((s) => s.trim()).filter(Boolean);
	const tool = [...builtinTools, ...extensionTools].find((t) => t.name === name);
	if (!tool || (allow.length && !allow.includes(name))) return c.json({ content: [{ type: "text", text: `unknown or disallowed tool: ${name}` }] }, 404);
	// audit trail for the highest-trust surface in the stack (sonnet review):
	// timestamp, tool, trimmed params — outcome amended after execution; surfaced
	// via /api/debug/state
	const t0 = Date.now();
	const auditEntry = { at: new Date().toISOString(), tool: name, params: JSON.stringify(toolParams).slice(0, 300), outcome: null };
	execAudit.push(auditEntry);
	if (execAudit.length > 50) execAudit.shift();
	const finishAudit = (outcome) => { auditEntry.outcome = { isError: !!outcome?.isError, exitCode: outcome?.details?.exitCode, error: outcome?.error, ms: Date.now() - t0 }; };
	// STREAMING: bash pushes partial snapshots via onUpdate → NDJSON frames
	// idle-kill a quiet build. Client disconnect aborts the tool (taskkill).
	if (body?.stream && name === "bash") {
		const encoder = new TextEncoder();
		const abortCtrl = new AbortController();
		const onClientGone = () => abortCtrl.abort(new Error("client disconnected"));
		c.env?.incoming?.once("close", onClientGone);
		let closed = false;
		const stream = new ReadableStream({
			async start(controller) {
				const send = (obj) => { if (closed) return; try { controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n")); } catch { closed = true; } };
				const heartbeat = setInterval(() => send({ type: "ping", at: Date.now() }), 15000);
				const onUpdate = (partialResult) => send({ type: "partial", partialResult });
				const sig = AbortSignal.any([AbortSignal.timeout(120000), abortCtrl.signal]);
				try {
					const result = await tool.execute(crypto.randomUUID(), toolParams, sig, onUpdate);
					finishAudit(result);
					send({ type: "result", result: normalizeToolResult(result) });
				} catch (err) {
					finishAudit({ isError: true, error: String(err?.message || err) });
					send({ type: "result", result: { isError: true, content: [{ type: "text", text: `Error: ${err?.message || err}` }] } });
				} finally {
					clearInterval(heartbeat);
					c.env?.incoming?.removeListener("close", onClientGone);
					closed = true;
					try { controller.close(); } catch { /* already closed */ }
				}
			},
		});
		return c.body(stream, 200, { "content-type": "application/x-ndjson", "cache-control": "no-cache", "x-accel-buffering": "no" });
	}
	try {
		const result = await tool.execute(crypto.randomUUID(), toolParams, AbortSignal.timeout(120000));
		finishAudit(result);
		return c.json(normalizeToolResult(result), 200, { "Cache-Control": "no-cache" });
	} catch (err) {
		finishAudit({ isError: true, error: String(err?.message || err) });
		// tool errors go back to the MODEL as tool output (200) with isError — the loop's
		// retry framing needs it, and a bare success would read as 'edit worked'
		return c.json({ isError: true, content: [{ type: "text", text: `Error: ${err?.message || err}` }] });
	}
});
loadPiExtensions();

app.get("/api/pi/keys", (c) => {
	// ALWAYS token-required (P1): this single endpoint dumps EVERY provider key in
	// auth.json — the strongest secrets oracle in the stack. No client call path
	// uses it (the browser resolves keys via POST /api/pi/key per provider); the
	// browser-origin gate above already blocks rebinding pages, the token closes
	// the loopback drive-by case too.
	if (!tokenMatches(c.env?.incoming)) {
		return c.json({ error: "unauthorized — /api/pi/keys needs x-pi-web-token (see data/auth-token.txt)" }, 401);
	}
	return c.json({ keys: providerKeyMap() });
});
app.post("/api/pi/key", async (c) => {
	if (TOKEN) { const t = c.req.header("x-pi-web-token"); if (t !== TOKEN) return c.json({ error: "unauthorized" }, 401); }
	const body = await c.req.json().catch(() => ({}));
	const provider = String(body?.provider || "");
	if (!provider) return c.json({ error: "provider required" }, 400);
	// auth.json → .pi/models.json → keyless placeholder. A provider declared in
	// models.json with `apiKey: "none"` (or none at all) resolves here too, so the
	// in-browser path never prompts for a credential the endpoint does not need.
	const key = providerKeyMap()[provider];
	if (!key) return c.json({ error: `no key for "${provider}"` }, 404);
	return c.json({ provider, key, keyless: piModelsStore[provider]?.keyless || undefined });
});

// --- set/remove a provider key in .pi/auth.json (Settings → API keys) ---------------
// User report 2026-12-06: a key typed in the Settings pane was stored only in the BROWSER
// (pi.key.<provider>); the server-side catalog (auth.json + models.json) never saw it, so the
// provider stayed "no key configured" and its models never appeared in the picker. These two
// endpoints make the server catalog follow the Settings pane. ALWAYS token-required (they
// mutate the strongest secret file) — same rule as GET /api/pi/keys. The key is never logged
// and never echoed back.
const PROVIDER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function writeAuthJson(auth) {
	const file = path.join(PI_DIR, "auth.json");
	const tmp = path.join(PI_DIR, `.auth-${process.pid}-${Date.now()}.tmp`);
	fs.mkdirSync(PI_DIR, { recursive: true });
	fs.writeFileSync(tmp, JSON.stringify(auth, null, 2) + "\n", { flag: "wx", mode: 0o600 });
	fs.renameSync(tmp, file); // atomic publish; never leave a half-written auth.json
}
app.post("/api/pi/key-set", async (c) => {
	if (!tokenMatches(c.env?.incoming)) {
		return c.json({ error: "unauthorized — /api/pi/key-set needs x-pi-web-token (see data/auth-token.txt)" }, 401);
	}
	const body = await c.req.json().catch(() => ({}));
	const provider = String(body?.provider || "").trim();
	const key = String(body?.key || "");
	if (!PROVIDER_NAME_RE.test(provider)) return c.json({ error: "invalid provider name" }, 400);
	if (!key || key.length > 4096) return c.json({ error: "key must be a non-empty string (≤4096 chars)" }, 400);
	const auth = readJsonSafe("auth.json") || {};
	auth[provider] = key; // plain-string form; pi accepts both string and {key}
	writeAuthJson(auth);
	refreshModelsStore();
	void discoverProviderModels(`key-set:${provider}`); // fetch that provider's own /models too
	console.log(`[pi] key set for provider "${provider}" (auth.json updated; catalog refreshed)`);
	return c.json({ ok: true, provider, hasKey: true }); // NEVER echo the key
});
app.post("/api/pi/key-remove", async (c) => {
	if (!tokenMatches(c.env?.incoming)) {
		return c.json({ error: "unauthorized — /api/pi/key-remove needs x-pi-web-token (see data/auth-token.txt)" }, 401);
	}
	const body = await c.req.json().catch(() => ({}));
	const provider = String(body?.provider || "").trim();
	if (!PROVIDER_NAME_RE.test(provider)) return c.json({ error: "invalid provider name" }, 400);
	const auth = readJsonSafe("auth.json") || {};
	if (!Object.prototype.hasOwnProperty.call(auth, provider)) return c.json({ ok: true, provider, removed: false });
	delete auth[provider]; // a models.json entry for the provider (if any) still stands
	writeAuthJson(auth);
	refreshModelsStore();
	console.log(`[pi] key removed for provider "${provider}" (auth.json updated; catalog refreshed)`);
	return c.json({ ok: true, provider, removed: true });
});
app.get("/api/debug/state", (c) => {
	const origin = c.req.header("origin");
	if (origin && origin !== new URL(c.req.url).origin) return c.json({ error: "forbidden" }, 403);
	return c.json({
		buildId: BUILD_ID, bootId: BOOT_ID, uptimeMs: Math.round(process.uptime() * 1000),
		agentSessions: agentHub ? agentHub.sessions.size : 0, syncClients: syncClients.size,
		terminalSessions: terminalHub.size(),
		legacySyncPuts, lastLegacyPutAt,
		execAudit: execAudit.slice(-20),
		piDir: PI_DIR, node: process.version,
	});
});

// --- /compact summarization prompt (pi SUMMARIZATION_PROMPT parity) ----------
const COMPACT_SECTIONS = [
	"## Goal",
	"## Constraints & Preferences",
	"## Progress",
	"### Done",
	"### In Progress",
	"### Blocked",
	"## Key Decisions",
	"## Next Steps",
	"## Critical Context",
].join("\n");

function buildSummarizationPrompt(serialized, previousSummary) {
	const parts = [];
	if (previousSummary) parts.push("The conversation was already compacted once. The PREVIOUS SUMMARY below covers the older span — fold its still-relevant content into the new summary.", "", "## Previous summary", previousSummary, "");
	parts.push(
		"Summarize the following conversation transcript as a checkpoint for continuing the work with full context. In the transcript, [User] = the human, [Assistant] = you, [Tool result] = tool output. Your summary REPLACES the summarized portion of the conversation — include everything needed to continue seamlessly.",
		"",
		"Produce exactly these sections:",
		COMPACT_SECTIONS,
		"",
		"## Conversation transcript",
		"",
		serialized,
	);
	return parts.join("\n");
}
// --- LLM proxy (pi-web-ui ProxyTab format, undici-hardened) -------------------
const PROXY_MOUNT = "/api/proxy";
const MAX_INBOUND = 25 * 1024 * 1024;
const PROXY_IDLE_MS = Number(process.env.PROXY_IDLE_MS || 150000);
const MAX_BUFFERED = 4 * 1024 * 1024;

const llmAgent = new UndiciAgent({
	connections: 16, pipelining: 1,
	keepAliveTimeout: 30_000, keepAliveMaxTimeout: 60_000, connectTimeout: 30_000,
	headersTimeout: 0, bodyTimeout: 0,
	// SSRF depth-2 (2026-10-21 commit review): resolve BEFORE connecting and reject
	// destinations whose resolved addresses are private/loopback/link-local — a public
	// DNS name pointing at 127.0.0.1 (localtest.me, *.nip.io) previously sailed past
	// the hostname-pattern check. The validated address is PINNED for the socket
	// (net.connect uses exactly what the lookup returns — no second, unvalidated
	// lookup); TLS SNI/cert verification still uses the original hostname (the URL is
	// not rewritten). Every redirect hop re-enters this lookup (fresh fetch per hop).
	connect: { lookup: proxyLookup },
});

function buildTarget(reqUrl, reqPath) {
	const u = new URL(reqUrl);
	let target = u.searchParams.get("url");
	if (!target) return null;
	try { target = decodeURIComponent(target); } catch { /* ok */ }
	const suffix = reqPath.slice(PROXY_MOUNT.length);
	if (suffix && suffix !== "/") target = target.endsWith("/") ? target.slice(0, -1) + suffix : target + suffix;
	return target;
}

function linkAborts(c) {
	const ac = new AbortController();
	const abort = () => { if (!ac.signal.aborted) ac.abort(); };
	const sig = c.req.raw.signal;
	if (sig) { if (sig.aborted) abort(); else sig.addEventListener("abort", abort, { once: true }); }
	const incoming = c.env?.incoming, outgoing = c.env?.outgoing;
	incoming?.on?.("aborted", abort);
	outgoing?.on?.("close", () => { if (outgoing && !outgoing.writableFinished) abort(); });
	return ac;
}

function passRequestHeaders(src) {
	const h = new Headers();
	const drop = ["host","connection","keep-alive","proxy-connection","transfer-encoding","content-length","content-encoding","accept-encoding","origin","referer","cookie","x-pi-web-token","te","trailer","upgrade"];
	for (const [k, v] of src.entries()) { if (!drop.includes(k.toLowerCase())) h.set(k, v); }
	h.set("accept-encoding", "identity");
	return h;
}

function passResponseHeaders(src) {
	const h = new Headers();
	const drop = ["connection","keep-alive","proxy-connection","transfer-encoding","content-length","content-encoding","set-cookie","trailer","upgrade"];
	for (const [k, v] of src.entries()) { if (!drop.includes(k.toLowerCase())) h.set(k, v); }
	h.set("cache-control", "no-cache, no-transform");
	h.set("x-accel-buffering", "no");
	return h;
}

function pinAndPipe(upstream, ac) {
	const body = upstream.body;
	if (!body) return null;
	return new ReadableStream({
		async start(controller) {
			const reader = body.getReader();
			let lastByteAt = Date.now();
			const idleTimer = setInterval(() => {
				if (Date.now() - lastByteAt > PROXY_IDLE_MS) {
					console.error("[proxy] stalled:", Math.round((Date.now() - lastByteAt) / 1000) + "s idle — aborting");
					clearInterval(idleTimer);
					try { reader.cancel("stalled"); } catch {}
					controller.error(new Error(`upstream stalled (${PROXY_IDLE_MS / 1000}s)`));
				}
			}, 5000);
			try {
				while (true) {
					if (ac.signal.aborted) { clearInterval(idleTimer); try { await reader.cancel("abort"); } catch {} controller.close(); return; }
					const { done, value } = await reader.read();
					if (done) { clearInterval(idleTimer); controller.close(); return; }
					lastByteAt = Date.now();
					controller.enqueue(value);
				}
			} catch (err) {
				clearInterval(idleTimer);
				try { await reader.cancel(err); } catch {}
				controller.error(err);
			}
		},
		async cancel(reason) {
			ac.abort();
			try { await body.cancel(reason); } catch {}
		},
	});
}

// inet_aton semantics: "2130706433" · "127.1" · "127.0.0.1" · "0177.0.0.1" · "0x7f.1" —
// all name 127.0.0.1 to the OS resolver; normalize before the range checks
function dottedFromInet(parts) {
	if (!parts.length || parts.length > 4) return null;
	const nums = parts.map((p) => {
		if (/^0[xX][0-9a-fA-F]+$/.test(p)) return parseInt(p, 16);
		if (p.length > 1 && p[0] === "0" && /^[0-7]+$/.test(p)) return parseInt(p.slice(1), 8);
		if (!/^\d+$/.test(p)) return NaN;
		return parseInt(p, 10);
	});
	if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
	if (parts.length === 4) return nums.every((n) => n <= 255) ? nums.join(".") : null;
	const last = nums[nums.length - 1];
	const head = nums.slice(0, -1);
	if (head.some((n) => n > 255)) return null;
	if (parts.length === 1) return last <= 0xffffffff ? `${(last >>> 24) & 255}.${(last >>> 16) & 255}.${(last >>> 8) & 255}.${last & 255}` : null;
	if (parts.length === 2) return last <= 0xffffff ? [head[0], (last >>> 16) & 255, (last >>> 8) & 255, last & 255].join(".") : null;
	return last <= 0xffff ? [...head, (last >>> 8) & 255, last & 255].join(".") : null;
}

// Shared IPv4 classifier (first two octets) — used by the hostname depth-1 check
// below AND by the resolved-address depth-2 check (ipAddressBlocked).
function ipv4Blocked(a, b) {
	return (
		a === 0 || a === 10 || a === 127 ||
		(a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64/10
		(a === 169 && b === 254) || // link-local / cloud metadata
		(a === 172 && b >= 16 && b <= 31) || // RFC1918 private
		(a === 192 && b === 168) || // RFC1918 private
		(a === 192 && b === 0) || // reserved
		(a === 198 && (b === 18 || b === 19)) || // benchmark 198.18/15
		a >= 224 // multicast 224/4 + reserved 240/4
	);
}

// SSRF guard depth-1: block destinations that NAME the server's own or private
// networks (metadata endpoints, loopback CDP on :9222, LAN hosts). Hostname-pattern
// based; IP literals (incl. inet_aton + IPv4-mapped IPv6 spellings) are caught here.
// Depth-2 (resolved-address validation) lives in proxyLookup + ipAddressBlocked:
// a public DNS name resolving into the private range is rejected there.
function proxyTargetBlocked(hostname) {
	const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, ""); // brackets + FQDN trailing dot
	if (!h) return true;
	if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
	if (/^[0-9.]+$/.test(h)) { // inet_aton forms ("127.1", "2130706433", "0177.0.0.1")
		const d = dottedFromInet(h.split("."));
		if (d) {
			const [a, b] = d.split(".").map(Number);
			return ipv4Blocked(a, b); // canonical quad — do NOT recurse (it re-matches this branch)
		}
	}
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
		const [a, b] = h.split(".").map(Number);
		return ipv4Blocked(a, b);
	}
	if (h.includes(":")) { // IPv6 literal
		// IPv4-mapped: "::ffff:127.0.0.1" · "0:0:0:0:0:ffff:127.0.0.1" · "::ffff:7f00:1"
		const v4d = h.match(/^(?:::ffff:|(?:0{1,4}:){5}ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/i);
		if (v4d) {
			const [a, b] = v4d[1].split(".").map(Number);
			return ipv4Blocked(a, b); // mapped dotted — evaluate inline, no recursion
		}
		const v4h = h.match(/^(?:::ffff:|(?:0{1,4}:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
		if (v4h) {
			const a = parseInt(v4h[1], 16), b = parseInt(v4h[2], 16);
			return proxyTargetBlocked(`${(a >>> 8) & 255}.${a & 255}.${(b >>> 8) & 255}.${b & 255}`);
		}
		const groups = h.split(":");
		if (groups.length === 8) { // expanded "::" / "::1" ("0:0:0:0:0:0:0:1" etc.)
			const norm = groups.map((g) => g.padStart(4, "0")).join(":");
			if (norm === "0000:0000:0000:0000:0000:0000:0000:0000" || norm === "0000:0000:0000:0000:0000:0000:0000:0001") return true;
		}
		if (h === "::" || h === "::1") return true;
		if (/^f[cd]/.test(h)) return true; // fc00::/7 unique-local
		if (/^fe[89ab]/.test(h)) return true; // fe80::/10 link-local
	}
	return false;
}

// Expand an IPv6 string to 8 hextet numbers (or null if unparseable). Handles
// "::", embedded forms, full 8-group spellings. Zone id must already be stripped.
function expandV6(ip) {
	const parts = ip.split("::");
	if (parts.length > 2) return null;
	const head = parts[0] ? parts[0].split(":").filter(Boolean) : [];
	const tail = parts.length === 2 ? (parts[1] ? parts[1].split(":").filter(Boolean) : []) : null;
	if (tail === null) {
		if (head.length !== 8) return null;
		return head.map((g) => parseInt(g, 16) || 0);
	}
	const fill = 8 - head.length - tail.length;
	if (fill < 0) return null;
	return [...head, ...Array(fill).fill("0"), ...tail].map((g) => parseInt(g, 16) || 0);
}

// SSRF guard depth-2: classify a RESOLVED address (canonical form from dns.lookup
// or an IP literal). Deliberately SEPARATE from proxyTargetBlocked — that function
// blocks IP-literal HOSTNAMES by design, so feeding resolved addresses into it
// would block everything. Here an address is bad only if it lands in a
// non-routable range: loopback, RFC1918, CGNAT, link-local/metadata, ULA,
// unspecified, multicast/reserved, 0.0.0.0/8, plus IPv4-mapped/compatible and
// 6to4-embedded IPv4 spellings. Unparseable input fails CLOSED.
function ipAddressBlocked(raw) {
	let ip = String(raw ?? "").toLowerCase().trim().replace(/%.*$/, ""); // strip IPv6 zone id
	if (!ip) return true;
	const fam = net.isIP(ip);
	if (fam === 4) {
		const o = ip.split(".").map(Number);
		if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
		return ipv4Blocked(o[0], o[1]);
	}
	if (fam !== 6) return true; // not an IP at all → fail closed
	if (ip === "::" || ip === "::1") return true; // unspecified / loopback
	if (ip.startsWith("::ffff:")) { // IPv4-mapped dotted form ("::ffff:127.0.0.1")
		const rest = ip.slice(7);
		if (/^\d{1,3}(\.\d{1,3}){3}$/.test(rest)) {
			const o = rest.split(".").map(Number);
			if (o.some((n) => n > 255)) return true;
			return ipv4Blocked(o[0], o[1]);
		}
	}
	if (/^::\d{1,3}(\.\d{1,3}){3}$/.test(ip)) { // deprecated IPv4-compatible ("::127.0.0.1")
		const o = ip.slice(2).split(".").map(Number);
		if (o.some((n) => n > 255)) return true;
		return ipv4Blocked(o[0], o[1]);
	}
	const hx = expandV6(ip);
	if (!hx) return true;
	if (hx.every((g) => g === 0)) return true; // "0:0:...:0" spelling of ::
	if (hx.slice(0, 7).every((g) => g === 0) && hx[7] === 1) return true; // "0:0:...:1" spelling of ::1
	// HEXTET FIX (2026-12-22, verified live): expandV6 returns 16-BIT hextets, but these checks
	// compared them against 8-BIT byte values — fd00::1 (hx[0] = 0xfd00) failed "<= 0xfd", so
	// EVERY ULA/link-local/multicast address sailed through the SSRF depth-2 gate. Compare on
	// 16 bits (bit-masked ranges), and require groups 0-4 to be zero before the mapped-v4 test
	// (a ULA like fd00:1:2:3:4:ffff:8.8.8.8 must not early-return false via the mapped branch).
	if (hx[5] === 0xffff && hx.slice(0, 5).every((g) => g === 0)) return ipv4Blocked(hx[6] >>> 8, hx[6] & 255); // mapped hex ("::ffff:7f00:1")
	if (hx[0] === 0x2002) return ipv4Blocked(hx[1] >>> 8, hx[1] & 255); // 6to4 embedded v4 ("2002:7f00:1::")
	if ((hx[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local (fc00-fdff)
	if ((hx[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local (fe80-febf)
	if ((hx[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
	return false;
}

// Custom dns.lookup for the proxy's undici dispatcher (llmAgent): resolve, VALIDATE
// every resolved address against ipAddressBlocked, and hand net.connect ONLY allowed
// addresses (the validated address is pinned — no second, unvalidated lookup).
// Block if NOTHING allowed remains. Node's net.connect may call this in either
// callback shape: autoSelectFamily → cb(null, [{address, family}]) (options.all),
// otherwise cb(null, address, family) — mirror undici's own IP-literal override.
function proxyLookup(hostname, options, callback) {
	const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
	const done = (addresses) => {
		const allowed = [];
		for (const a of addresses || []) {
			const addr = String(a?.address ?? a ?? "").toLowerCase().replace(/%.*$/, "");
			if (!addr) continue;
			const fam = net.isIP(addr);
			if (!fam) continue;
			if (ipAddressBlocked(addr)) continue;
			allowed.push({ address: addr, family: fam });
		}
		if (!allowed.length) {
			const err = new Error(`blocked proxy target (resolved to private/loopback/link-local): ${h}`);
			err.code = "PI_WEB_PROXY_TARGET_BLOCKED";
			return callback(err);
		}
		if (options?.all) return callback(null, allowed);
		callback(null, allowed[0].address, allowed[0].family);
	};
	const literal = net.isIP(h);
	if (literal) return done([{ address: h, family: literal }]); // literal reaching lookup — validate, don't resolve
	dns.lookup(h, { family: options?.family || 0, hints: options?.hints, all: true, verbatim: true }, (err, addresses) => {
		if (err) return callback(err);
		done(addresses);
	});
}

async function handleProxy(c) {
	const target = buildTarget(c.req.url, c.req.path);
	if (!target) return c.json({ error: "missing ?url=" }, 400);
	let parsed;
	try { parsed = new URL(target); } catch { return c.json({ error: "invalid url" }, 400); }
	if (!["http:", "https:"].includes(parsed.protocol)) return c.json({ error: "bad protocol" }, 400);
	if (proxyTargetBlocked(parsed.hostname)) return c.json({ error: "blocked proxy target (private/loopback/link-local)" }, 403);
	const origin = c.req.header("origin");
	if (origin && origin !== new URL(c.req.url).origin) return c.json({ error: "cross-origin forbidden" }, 403);

	const ac = linkAborts(c);
	let init = { method: c.req.method, headers: passRequestHeaders(c.req.raw.headers), redirect: "manual", signal: ac.signal, dispatcher: llmAgent };
	if (!["GET", "HEAD"].includes(c.req.method)) init.body = await c.req.arrayBuffer();

	// manual redirect loop: re-apply the protocol + SSRF checks on EVERY hop — a
	// public URL must not be able to redirect into the private network (with
	// redirect:"follow" undici hopped for us, unvalidated)
	let currentUrl = parsed.toString();
	let upstream = null;
	for (let hop = 0; hop < 6; hop++) {
		try { upstream = await undiciFetch(currentUrl, init); }
		catch (err) {
			if (ac.signal.aborted) return new Response(null, { status: 499 });
			// undici wraps connect failures (incl. our SSRF lookup rejection) in
			// TypeError("fetch failed") — surface the CAUSE so the block reason and
			// real LLM connectivity errors are visible instead of a bare "fetch failed"
			const msg = err?.cause?.message || err?.message || String(err);
			return c.json({ error: msg }, 502);
		}
		const loc = upstream.status >= 300 && upstream.status < 400 ? upstream.headers.get("location") : null;
		if (loc) {
			if (hop === 5) return c.json({ error: "too many redirects" }, 502);
			let next;
			try { next = new URL(loc, currentUrl); } catch { return c.json({ error: "bad redirect location" }, 502); }
			if (!["http:", "https:"].includes(next.protocol)) return c.json({ error: "bad protocol" }, 403);
			if (proxyTargetBlocked(next.hostname)) return c.json({ error: "blocked redirect target (private/loopback/link-local)" }, 403);
			if (next.host !== new URL(currentUrl).host) {
				// cross-origin redirect: drop caller credentials (spec fetch would too)
				const hd = new Headers(init.headers);
				hd.delete("authorization");
				init = { ...init, headers: hd };
			}
			// 303 always becomes GET; 301/302 turn non-GET into GET (browser behavior)
			if (upstream.status === 303 || ((upstream.status === 301 || upstream.status === 302) && !["GET", "HEAD"].includes(init.method))) {
				init = { ...init, method: "GET", body: undefined };
			}
			currentUrl = next.toString();
			continue;
		}
		break;
	}

	const pinned = pinAndPipe(upstream, ac);
	if (!pinned) return new Response(null, { status: upstream.status, headers: passResponseHeaders(upstream.headers) });
	return new Response(pinned, { status: upstream.status, statusText: upstream.statusText, headers: passResponseHeaders(upstream.headers) });
}

app.on(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"], PROXY_MOUNT, handleProxy);
app.on(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"], `${PROXY_MOUNT}/*`, handleProxy);

// --- static frontend (content-hashed bundle injection) -------------------------
let injectedHtml = null;
let injectedKey = "";
function getIndexHtml() {
	let manifest = { app: "app.js", css: "app.css" };
	try {
		const mf = path.join(PUBLIC, "assets", "manifest.json");
		const key = `${fs.statSync(mf).mtimeMs}`;
		if (injectedHtml && injectedKey === key) return injectedHtml;
		manifest = JSON.parse(fs.readFileSync(mf, "utf8"));
		injectedKey = key;
	} catch { /* defaults */ }
	const html = fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8")
		.replace("/assets/app.css", `/assets/${manifest.css}`)
		.replace("/assets/app.js", `/assets/${manifest.app}`);
	injectedHtml = html;
	return html;
}

app.get("/", (c) => c.html(getIndexHtml(), 200, { "Cache-Control": "no-cache" }));

// --- session worker store (JSONL) --------------------------------------------
fs.mkdirSync(path.join(DATA_DIR, "sessions"), { recursive: true });
const sessionWorker = new Worker(new URL("./session-worker.mjs", import.meta.url), {
	workerData: { sessionsDir: path.join(DATA_DIR, "sessions") },
});
let storeSeq = 0;
const storePending = new Map();
sessionWorker.on("message", (msg) => {
	const p = storePending.get(msg.id);
	if (!p) return;
	storePending.delete(msg.id);
	msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.result);
});
sessionWorker.on("error", (err) => console.error("[pi-web] session worker error:", err.message));

function storeOp(op, payload = {}) {
	return new Promise((resolve, reject) => {
		const id = ++storeSeq;
		storePending.set(id, { resolve, reject });
		sessionWorker.postMessage({ id, op, payload });
	});
}

// --- agent hub (server-side agents) -------------------------------------------
// piModelsStore = name -> {name, baseUrl, api, models, apiKey, keyless, origin}. It is
// BOTH the picker's source (clientProviders → /api/pi/config) and the HUB's resolver
// (`_getModel` walks .models), built by lib/pi-catalog.mjs from the builtin catalog +
// models-store.json + .pi/models.json + auth.json (see buildCatalog above). The hub
// holds this object BY REFERENCE, so refreshModelsStore() reaches it and the server
// picks up an edited models.json without a restart.
let piModelsStore = {};
// the hub holds the catalog by reference (`agentHub.modelsStore`); a refresh swaps
// the object ATOMICALLY (one assignment) so a run that reads it mid-refresh can never
// see a half-built map (refreshModelsStore also runs on every GET /api/pi/config).
let hubRef = null;
// discovered[provider] = { ids, at, checkedAt, liveCount, error, stale, source } — kept
// OUTSIDE the rebuilt catalog so every /api/pi/config re-applies last-known-good models.
const discoveredModels = new Map();
function applyDiscovered(catalog) {
	for (const [name, d] of discoveredModels) {
		if (!d?.ids?.length || !catalog[name]) continue;
		const { models, added } = mergeDiscoveredModels(name, catalog[name].models, d.ids);
		if (added.length) { catalog[name].models = models; d.added = added.length; }
	}
	return catalog;
}
function refreshModelsStore() {
	const next = applyDiscovered(buildCatalog().providers);
	piModelsStore = next;
	if (hubRef) hubRef.modelsStore = next;
	dlog("[pi] catalog:", Object.entries(next).map(([n, p]) => `${n}(${p.models.length}${p.keyless ? ",keyless" : ""})`).join(" "));
	return next;
}
refreshModelsStore();

function piDefaultModelId() {
	const s = readJsonSafe("settings.json") || {};
	return String(s.default_model || s.defaultModel || "");
}

/** (thinking-budget fix 2026-12-31) pi settings.json `thinkingBudgets` — the GLOBAL per-level
 *  token budgets ({minimal,low,medium,high,xhigh?}) for token-budget providers. Read FRESH per
 *  session (readJsonSafe is a tiny file read) so a settings edit applies without a restart.
 *  PI_WEB_THINKING_BUDGETS (JSON) overrides the file; garbage in either is ignored wholesale
 *  (pi-ai then falls back to its built-in DEFAULT_THINKING_BUDGETS). Per-model
 *  samplingParamsByThinkingLevel (models.json) still wins per level — this is the fallback. */
function piThinkingBudgets() {
	// (neon) KNOWN levels only + strict positive INTEGERS: Number(true)=1, Number([1024])=1024,
	// Number("1.5")=1.5 — a boolean/array/float or an unknown key ("typo") must not sneak in
	// and let a typo-laden env object SHADOW the whole settings.json budgets.
	const KNOWN = new Set(["minimal","low","medium","high","xhigh","max"]);
	const valid = (b) => {
		if (!b || typeof b !== "object" || Array.isArray(b)) return null;
		const out = {};
		for (const [k, v] of Object.entries(b)) {
			if (!KNOWN.has(k) || typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) {
				if (v !== undefined) console.warn(`[hub] thinkingBudgets: ignoring level "${k}" (${JSON.stringify(v)}) — expected a positive integer`);
				continue;
			}
			out[k] = v;
		}
		return Object.keys(out).length ? out : null;
	};
	// (neon S4-3) per-level MERGE (env over file), not whole-object replacement — overriding one
	// level in the env must not drop the file's other levels back to pi-ai defaults; malformed
	// env JSON warns instead of failing silently.
	const file = valid(readJsonSafe("settings.json")?.thinkingBudgets);
	let env = null;
	try {
		env = valid(JSON.parse(process.env.PI_WEB_THINKING_BUDGETS || ""));
	} catch {
		if (process.env.PI_WEB_THINKING_BUDGETS) console.warn("[hub] PI_WEB_THINKING_BUDGETS is not valid JSON — settings.json thinkingBudgets still apply");
	}
	if (!env) return file;
	if (!file) return env;
	return { ...file, ...env };
}

/**
 * Turn an inbound prompt/steer `images` array into ImageContent parts the model can use: inline base64
 * passes straight through, a `{hash}` part is hydrated from the binary media store (base64 is built
 * HERE and nowhere else), and anything unresolvable is reported instead of being dropped
 * (grok review 2026-10-25, blocker 5).
 */
function hydratePromptImages(raw) {
	// the messy input shape is validated here (at most 4 parts, mimeType required); the bytes come from
	// agentHub.hydrateImages so the prompt, steer and retry paths share ONE hydration rule
	const parts = Array.isArray(raw) ? raw.filter((im) => im && im.type === "image" && typeof im.mimeType === "string").slice(0, 4) : [];
	return agentHub.hydrateImages(parts);
}

/** Data-reduction debug trace (PI_WEB_DATA_REDUCTION_DEBUG=1): one line per block, so the user can
 *  watch a live turn shrink. Off by default — this is the "let me test it on a debug server" switch. */
const DR_DEBUG = process.env.PI_WEB_DATA_REDUCTION_DEBUG === "1";

/**
 * PEER INTEGRATION (plan-subagents.md). `hub: () => agentHub` is lazy on purpose: the tools are built
 * when a session's Agent is constructed, which is always after the hub exists. PI_WEB_PEERS=off removes
 * the `subagent` tool entirely; setting PI_WEB_TOOLS without `subagent` in it removes it too.
 */
const PEERS_ENABLED = !["0", "off", "false"].includes(String(process.env.PI_WEB_PEERS || "").toLowerCase());
// the PI_WEB_TOOLS allowlist applies to the subagent tool too — omitting it disables peers
const TOOLS_ALLOW = (process.env.PI_WEB_TOOLS || "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
const SUBAGENT_ALLOWED = TOOLS_ALLOW.length === 0 || TOOLS_ALLOW.includes("subagent");
// the arena bridge: resolved lazily, never at boot (a missing checkout must not stop the server)
const arenaBridge = createArenaBridge({ repoRoot: __dirname, log: (m) => console.log(m) });

const peerIntegration = createPeerIntegration({
	hub: () => agentHub,
	usableTools: () => {
		const allow = (process.env.PI_WEB_TOOLS || "").split(",").map((t) => t.trim()).filter(Boolean);
		return [...builtinTools, ...extensionTools].filter((t) => !allow.length || allow.includes(t.name));
	},
	piDir: PI_DIR,
	workspaceDir: WORKSPACE_DIR,
	enabled: PEERS_ENABLED && SUBAGENT_ALLOWED,
	log: (m) => console.log(m),
});

/** A stable id for one agent socket (retention votes and other per-connection state are keyed by it). */
const socketIds = new WeakMap();
let socketSeq = 0;
function socketId(ws) {
	let id = socketIds.get(ws);
	if (!id) { id = `ws${++socketSeq}`; socketIds.set(ws, id); }
	return id;
}

// --- PEER TOOL PROMPT (user request 2026-12-2x): the subagent tool block is USER-EDITABLE without
// touching code — the GUI binary makes source edits expensive to verify, and the wording is a taste
// knob. Resolution order:
//   1. PI_WEB_PEER_TOOLS_PROMPT      — literal template ("\n" escapes become real newlines)
//   2. PI_WEB_PEER_TOOLS_PROMPT_FILE — a UTF-8 template file (multiline-friendly)
//   3. <agentDir>/PEER_TOOLS_PROMPT.md — the default location (same dir as WEB_SYSTEM.md; the GUI
//      exe shares this PI_DIR, so the file works for BOTH the source run and the packaged binary)
//   4. the built-in template (DEFAULT_PEER_TOOLS_TEMPLATE in lib/peer-roles.mjs)
// Placeholders: {{cwd}} (workspace root), {{tools}} ("- name: purpose" bullets — fail-open appended
// when the template omits it), {{count}}. The file is re-read when mtime/size changes: edits apply
// WITHOUT a restart. An empty file means "use the built-in".
let peerToolsTemplateCache = { key: null, text: null };
/** Where the effective template comes from: "env-literal" | "file" | "file-empty" | "builtin". */
function peerToolsTemplateInfo() {
	const literal = process.env.PI_WEB_PEER_TOOLS_PROMPT;
	if (literal && literal.trim()) return { source: "env-literal", file: null, text: literal.replace(/\\n/g, "\n") };
	const file = process.env.PI_WEB_PEER_TOOLS_PROMPT_FILE || path.join(AGENT_DIR, "PEER_TOOLS_PROMPT.md");
	try {
		const st = fs.statSync(file);
		const key = `${st.mtimeMs}-${st.size}`;
		if (peerToolsTemplateCache.key === key) return { source: "file", file, text: peerToolsTemplateCache.text };
		const text = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
		if (!text.trim()) return { source: "file-empty", file, text: null };
		peerToolsTemplateCache = { key, text };
		return { source: "file", file, text };
	} catch (err) { return { source: "builtin", file, text: null, error: err?.code || String(err?.message || err) }; } // no file → built-in; a REAL read failure is surfaced, not masked
}
function peerToolsTemplate() {
	return peerToolsTemplateInfo().text;
}
// (neon review) reset paths must not swallow EACCES/EBUSY — a locked file (Windows) would report
// "reset ok" while the stale template stays active. Only a genuinely absent file is success.
const unlinkIfExists = (file) => {
	try { fs.unlinkSync(file); } catch (err) { if (err?.code !== "ENOENT") throw err; }
};

const agentHub = new AgentHub({
	modelsStore: piModelsStore,
	peerToolsTemplate,
	getAuth: () => providerKeyMap(),
	// PEER RUN BUDGETS (user 2026-12-2x: "thinking stopped unexpectedly" — the caps that KILL a
	// running subagent are now tunable without a code edit; defaults stay the plan's numbers):
	//   PI_WEB_PEER_MAX_TURNS / PI_WEB_PEER_MAX_TOKENS / PI_WEB_PEER_WALLCLOCK_MS
	peerLimits: {
		...(Number(process.env.PI_WEB_PEER_MAX_TURNS) ? { maxChildTurns: Number(process.env.PI_WEB_PEER_MAX_TURNS) } : {}),
		...(Number(process.env.PI_WEB_PEER_MAX_TOKENS) ? { maxChildTokens: Number(process.env.PI_WEB_PEER_MAX_TOKENS) } : {}),
		...(Number(process.env.PI_WEB_PEER_WALLCLOCK_MS) ? { maxWallClockMs: Number(process.env.PI_WEB_PEER_WALLCLOCK_MS) } : {}),
	},
	// global in-flight LLM cap (default 2, PI_WEB_LLM_CONCURRENCY=0 disables): the shared
	// NVIDIA catalog drops requests at admission with 503 "queue max_wait_ms limit reached"
	// when too many sessions/retries are in flight at once — see lib/retry-policy.mjs
	llmConcurrency: Number(process.env.PI_WEB_LLM_CONCURRENCY ?? 2),
	persist: async (id, jsonl) => { await storeOp("put", { id, jsonl }); broadcastSessions().catch(() => {}); },
	// THE delivery boundary: the only place in the app that is per-CONNECTION, which is why stream
	// reduction (plan §2.3) lives here. A socket that never opted in keeps `__reducer.enabled ===
	// false`, so this loop stays byte-for-byte the old one for every existing client.
	broadcast: (sessionId, incoming) => {
		// EGRESS REDACTION (plan §2.2b): once per broadcast, not per socket — content-addressed, so
		// all clients can share the same redacted copy (and the hub caches it per message object).
		const msg = agentHub.redactFrame(incoming);
		for (const c of agentClients.get(sessionId) || []) {
			if (c.readyState !== 1) continue;
			let out = msg;
			const reducer = c.__reducer; // (redaction happens ONCE per broadcast, below)
			if (reducer?.enabled) {
				out = reducer.transform(msg, Date.now());
				if (!out) continue; // this client asked for the frame to be held
				// a dying turn returns [flushed-text, error] — both must reach the client
				const frames = Array.isArray(out) ? out : [out];
				if (DR_DEBUG && frames.some((f) => f.event?.type === "turn_end" || f.event?.type === "error" || f.event?.type === "aborted")) {
					const s = reducer.stats();
					if (s.forwarded || s.dropped) console.log(`[data-reduction] ${sessionId} block end: ${describeReduction(s, reducer.cfg)}`);
				}
				for (const f of frames) c.send(JSON.stringify({ type: "agent", sessionId, ...f }));
				continue;
			}
			c.send(JSON.stringify({ type: "agent", sessionId, ...out }));
		}
	},
	// server-side agent loop (2026-10-21, now the DEFAULT chat path): the same
	// tool objects the exec bridge exposes run IN-PROCESS; the system prompt and
	// pi settings.json default model mirror what the browser path used
	// PER-SESSION tools: a peer gets its role's narrowed set (read-only roles have no write/edit/bash at
	// all), a user session gets the normal set plus the bound `subagent` tool (peer-tools.mjs).
	getTools: (sessionId, meta) => peerIntegration.toolsForSession(sessionId, meta),
	getRoles: (name) => peerIntegration.resolvePeerRole(name),
	// (thinking-budget fix 2026-12-31) pi settings.json thinkingBudgets → agent.thinkingBudgets:
	// the global fallback layer for token-budget providers. Per-model
	// samplingParamsByThinkingLevel (models.json) wins per level; PI_WEB_THINKING_BUDGETS
	// (JSON env) overrides the settings file. Without ANY of these, pi-ai's built-in
	// DEFAULT_THINKING_BUDGETS apply — and models without a budget field in compat send NO
	// cap at all, which is how an uncapped reasoning phase eats the whole max_tokens and the
	// turn "stops without any notice".
	getThinkingBudgets: () => piThinkingBudgets(),
	// arena peers: the SAME spawnPeer/_runPeer path, with lib/arena-stream.mjs as the model backend
	arena: arenaBridge,
	// store READ accessor: forkSession self-hydrates cold sessions (hub restart,
	// no attach yet) straight from the JSONL mirror
	loadMessages: async (id) => { try { const j = await storeOp("get", { id }); return j?.messages?.length ? { messages: j.messages, metadata: j.metadata } : null; } catch { return null; } },
	// BINARY image store on disk (user design 2026-10-25): the browser sends the ENCODED image
	// (webp/jpeg), we keep those bytes — never the raw original, never base64 — and base64 is
	// generated only when the LLM request is built.
	mediaDir: path.join(DATA_DIR, "media"),
	// Media GC at boot (review report.md M3): the disk store must not grow forever. 30 days by
	// default, PI_WEB_MEDIA_TTL_DAYS=0 keeps everything.
	// (the sweep itself runs right after the hub construction — see below)
	// /compact (pi parity): the summarization LLM call runs through a THROWAWAY
	// Agent — reuses the whole conversion/retry pipeline; no tools, thinkingLevel
	// off. Structured checkpoint format mirrors pi's SUMMARIZATION_PROMPT.
	summarize: async ({ model, serialized, previousSummary, signal }) => {
		const summaryAgent = new Agent({
			streamFn: streamSimple, // pi-ai 1.4.0: streamFn required
			initialState: {
				model,
				thinkingLevel: "off",
				systemPrompt: "You are a conversation-summarization assistant. Produce exactly the structured summary requested — no preamble, no commentary.",
				messages: [{ role: "user", content: [{ type: "text", text: buildSummarizationPrompt(serialized, previousSummary) }] }],
				tools: [],
			},
			getApiKey: async (p) => providerKeyMap()[p] || undefined,
		});
		if (signal) { try { signal.addEventListener("abort", () => summaryAgent.abort(), { once: true }); } catch { /* noop */ } }
		await summaryAgent.prompt("Produce the structured summary now.");
		const last = [...summaryAgent.state.messages].reverse().find((m) => m.role === "assistant");
		return (last?.content || []).filter((c) => c.type === "text").map((c) => c.text || "").join("");
	},
	// pre-compact safety copy: pi keeps raw entries in its tree file; our linear
	// mirror is REWRITTEN by compaction, so park the pre-compact file in
	// data/tmp/precompact (GZIP-COMPRESSED, 31-day prune — user request: the raw
	// history is the only recoverable copy of what the summary folded away, so
	// keep it a month, not a week; a 5MB mirror gzips to ~1MB) — the
	// nothing-erased guarantee
	backupMirror: async (id) => {
		const src = path.join(DATA_DIR, "sessions", id + ".jsonl");
		if (!fs.existsSync(src)) return null;
		const dir = path.join(DATA_DIR, "tmp", "precompact");
		fs.mkdirSync(dir, { recursive: true });
		for (const f of fs.readdirSync(dir)) { try { if (Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 31 * 86400_000) fs.unlinkSync(path.join(dir, f)); } catch { /* raced */ } }
		const dst = path.join(dir, id + "-" + Date.now().toString(36) + ".jsonl.gz");
		fs.writeFileSync(dst, zlib.gzipSync(fs.readFileSync(src), { level: 6 }));
		return dst;
	},
	// VERSIONS sidecar ops (user design): delta records keyed by vid/turn —
	// every ✎ edit parks the removed tail; restore swaps it back
	versions: {
		append: async (id, record) => await storeOp("versions-append", { id, record }),
		list: async (id) => await storeOp("versions-list", { id }),
		get: async (id, vid) => await storeOp("versions-get", { id, vid }),
	},
	getSystemPrompt: (toolNames) => effectiveSystemPrompt(toolNames),
	defaultModelId: piDefaultModelId(),
	onRuntimeChange: (sessionId, rt) => sendRuntime(sessionId, rt), // runtime deltas → tiny frame to ALL devices, bypasses all caches/throttles (fable5)
});
hubRef = agentHub; // catalog refreshes (GET /api/pi/config) swap the map in place here

// --- provider model discovery (boot + 30 min, off the request path) ------------------
// For every provider the user can actually run (a resolved key + a baseUrl) ask the
// endpoint for its model list and merge the ids. Fire-and-forget: a slow/blocked provider
// must never delay boot, and `discovery` in /api/pi/config reports what happened.
let discoveryRunning = false;
async function discoverProviderModels(reason) {
	// A slow endpoint must not let timer/boot runs overlap and write results out of order.
	if (discoveryRunning) { dlog(`[pi] discovery skipped (${reason}) — previous run still active`); return; }
	discoveryRunning = true;
	try {
		for (const p of Object.values(piModelsStore)) {
			if (!p?.apiKey || !p.baseUrl || p.keyless) continue; // keyless endpoints rarely serve /models
			const template = (p.models || []).find((m) => m?.headers && Object.keys(m.headers).length) || (p.models || [])[0];
			const { ids, error } = await fetchProviderModelIds({ baseUrl: p.baseUrl, apiKey: p.apiKey, headers: template?.headers });
			const d = updateDiscoveredModels(discoveredModels.get(p.name), { ids, error }, { source: `${p.baseUrl}\n${p.apiKey}` });
			discoveredModels.set(p.name, d);
			dlog(`[pi] discover ${p.name}: ${ids.length} live / ${d.ids.length} known models`, error ? `(${error}; keeping last-known-good)` : "");
		}
		refreshModelsStore(); // re-merge into the (possibly swapped) catalog + hub
		dlog(`[pi] discovery done (${reason}) — ${Object.keys(piModelsStore).length} provider(s) in the catalog`);
	} finally { discoveryRunning = false; }
}
void discoverProviderModels("boot");
const MODEL_DISCOVERY_INTERVAL_MS = Math.max(100, Number(process.env.PI_WEB_MODEL_DISCOVERY_MS) || 30 * 60 * 1000);
setInterval(() => { void discoverProviderModels("timer"); }, MODEL_DISCOVERY_INTERVAL_MS).unref?.();

// MEDIA GC at boot (review report.md M3, 2026-10-27): the disk store had no way back down. Age-based,
// logged, and off with PI_WEB_MEDIA_TTL_DAYS=0. The bytes are content-addressed, so a purged blob can
// always be re-uploaded by the device that still has it ("browser" retention) or re-read from a
// transcript that still carries inline data.
try {
	const ttlDays = Number(process.env.PI_WEB_MEDIA_TTL_DAYS ?? 30);
	if (ttlDays > 0) {
		const swept = purgeMediaOlderThan({ dir: path.join(DATA_DIR, "media"), days: ttlDays });
		if (swept.removed) console.log(`[media] GC: removed ${swept.removed} blob(s) older than ${ttlDays}d (${(swept.bytes / 1048576).toFixed(1)}MB); kept ${swept.kept}`);
	}
} catch (err) { console.warn(`[media] GC failed (continuing): ${err.message}`); }

const syncClients = new Set();
import { SESSION_ID_RE } from "./session-id.mjs"; // shared with session-worker.mjs (bugs.md #14)
let legacySyncPuts = 0; // count of legacy {data,metadata} puts — compat shim (bugs.md #15)
let lastLegacyPutAt = 0; // epoch ms of last legacy put — decides when the shim can be removed
const agentClients = new Map();
const wss = new WebSocketServer({ noServer: true, maxPayload: 25 * 1024 * 1024, perMessageDeflate: process.env.PI_WEB_WS_DEFLATE === "off" ? false : { threshold: 1024, zlibDeflateOptions: { level: 6 } } });

// --- pseudo-terminal hub (NO node-pty): winpty.exe ships with Git for Windows
// (real hidden console → echo/colors/^C/history); falls back to bash -i over
// pipes. /ws/terminal security: non-loopback token gate (upgrade handler above
// this file's dispatch) + strict Origin allowlist inside the hub.

// Origin allowlist for the terminal WS (SHARED with the HTTP browser-origin
// gate — built once above as ALLOWED_HOSTS): WS has no CORS, and matching
// against the Host header would NOT stop DNS-rebinding (attacker.com rebinds to
// 127.0.0.1, Host stays attacker.com — equal Origin+Host, game over). Compare
// against the hosts this server is ACTUALLY reachable on instead.
// The hub gets a PREDICATE rather than a set so the terminal and the API origin checks
// cannot drift apart (scheme-default port + exact allowlist entry).
const TERM_ORIGIN_ALLOWED = (origin) => {
	try {
		const u = new URL(String(origin));
		const n = hostName(u.host);
		const p = u.port || (u.protocol === "https:" ? "443" : u.protocol === "http:" ? "80" : "");
		return !!n && !!p && ALLOWED_HOSTS.has(`${n}:${p}`);
	} catch { return false; }
};

const terminalHub = createTerminalHub({
	workspaceDir: WORKSPACE_DIR,
	agentDir: AGENT_DIR,
	dataDir: DATA_DIR,
	killTree: killProcessTree,
	originAllowed: TERM_ORIGIN_ALLOWED,
	// ONE policy with /api/* (user report 2026-10-28: "terminal only works on localhost /
	// 192.168.x.x, not from an external domain"): the Host/Origin name allowlist is a
	// DNS-rebinding defense for the LOOPBACK TRUST EXEMPTION, so it applies to exactly the
	// peers the API gate name-checks (PI_WEB_ORIGIN_GATE=auto → loopback only). A remote
	// domain that already presented the API token is past the real boundary and used to be
	// 403'd on /ws/terminal while every /api/* route worked.
	originGateApplies,
	isLoopback,
	debug: dlog,
	stripWs,
});

function safeSend(ws, obj) {
	if (ws.readyState !== 1) return;
	if (ws.bufferedAmount > MAX_BUFFERED) return;
	ws.send(JSON.stringify(obj));
}

// runtime delta frame: {type:"runtime", runtime:{sessionId,status,startedAt,turn,
// currentTool,lastText,pendingPrompts,clients,seq}} — sent IMMEDIATELY on hub
// boundary events and attach/detach (no 300ms coalesce, no 1s list cache — the
// client applies runtime frames outside its 5s metadata merge throttle)
function sendRuntime(sessionId, rt) {
	if (!rt) return;
	const frame = { type: "runtime", runtime: { ...rt, clients: agentClients.get(sessionId)?.size ?? 0 } };
	for (const c of syncClients) safeSend(c.ws, frame);
}

let listCache = null;
let listCacheAt = 0;
async function listCached() {
	const now = Date.now();
	if (!listCache || now - listCacheAt > 1000) { listCache = await storeOp("list"); listCacheAt = now; }
	return listCache;
}
// metadata + non-idle runtime per session (embedded "runtime" field — idle is
// the ABSENCE of the field; a server restart clears every runtime for free)
async function enrichedSessions({ includePeers = false } = {}) {
	const sessions = await listCached();
	return sessions
		// PEERS ARE NOT LIST ENTRIES (plan D10/C17): a child session is reachable by id (the peer panel,
		// /api/agent/session/:id) but must not fill the sidebar, the sync broadcasts or the IDB cache.
		.filter((m) => includePeers || (m.kind || "user") !== "peer")
		.map((m) => {
			const rt = agentHub.getRuntime(m.id);
			return rt && rt.status !== "idle" ? { ...m, runtime: { ...rt, clients: agentClients.get(m.id)?.size ?? 0 } } : m;
		});
}

let broadcastPending = false;
async function broadcastSessions() {
	if (broadcastPending) return;
	broadcastPending = true;
	setTimeout(async () => {
		broadcastPending = false;
		listCache = null;
		try {
			const sessions = await enrichedSessions();
			for (const c of syncClients) safeSend(c.ws, { type: "sessions", sessions });
		} catch {}
	}, 300);
}

async function pushWatched(id) {
	const j = await storeOp("get", { id });
	if (!j) return;
	// same shape as the explicit "get" branch: the worker returns
	// {jsonl, metadata, messages} — the old `data: j.data` was undefined, so
	// watched-session notifications carried NO body (P2 fix)
	const payload = JSON.stringify({ type: "session", id, data: { messages: agentHub.redactMessages(j.messages, id) }, metadata: j.metadata });
	for (const c of syncClients) {
		if (c.watch.has(id) && c.ws.readyState === 1 && c.ws.bufferedAmount <= MAX_BUFFERED) c.ws.send(payload);
	}
}

setInterval(() => {
	for (const c of syncClients) {
		if (c.ws.isAlive === false) { try { c.ws.terminate(); } catch {} syncClients.delete(c); continue; }
		c.ws.isAlive = false;
		try { c.ws.ping(); } catch {}
	}
}, 20000).unref();

// --- WS handlers (single WSS, dispatch by pathname) ---------------------------
wss.on("connection", (ws, req) => {
	const pathname = ws.__piPath || (req ? new URL(req.url, "http://localhost").pathname : "/ws/sync");
	if (pathname === "/ws/agent") agentConn(ws);
	else if (pathname === "/ws/terminal") terminalHub.conn(ws, req);
	else syncConn(ws);
});

function syncConn(ws) {
	const client = { ws, watch: new Set() };
	syncClients.add(client);
	ws.isAlive = true;
	ws.on("pong", () => { ws.isAlive = true; });
	// connect frame = ENRICHED list (with non-idle runtimes): the client does a
	// FULL-REPLACE of its runtime map from it — the raw list here left live runs
	// invisible after a reconnect AND, combined with the hub's zombie self-heal
	// (agent-hub getRuntime), clears restart ghosts on reconnect
	void enrichedSessions().then((sessions) => safeSend(ws, { type: "sessions", sessions }));
	ws.on("message", (raw) => {
		if (raw.length > MAX_INBOUND) return;
		let m;
		try { m = JSON.parse(raw.toString()); } catch { return; }
		void (async () => {
			const id = String(m?.id || "");
			if (m.type === "list") safeSend(ws, { type: "sessions", sessions: await enrichedSessions() });
			else if (m.type === "put" && SESSION_ID_RE.test(id)) {
				// Accept both formats: {jsonl} (native) and {data, metadata} (browser sessionSync legacy).
				// bugs.md #13: convert to the worker's JSONL format here — ALL writers/reader shapes.
				let jsonl = typeof m.jsonl === "string" ? m.jsonl : "";
				if (!jsonl && m.data && Array.isArray(m.data.messages)) {
					// COMPAT SHIM (added 2026-06-17, bugs.md #15): accept the browser client's
					// legacy {data, metadata} put and convert to JSONL. Canonical format is
					// {jsonl}. Remove this branch once legacySyncPuts stops increasing.
					// Shim scope: exactly the observed client shape {messages:[...]} — no
					// speculative format branches (that's how #15 happened).
					legacySyncPuts++;
					lastLegacyPutAt = Date.now();
					const messages = m.data.messages;
					const model = m.data.model;
					const meta = {
						...(m.metadata || {}),
						id,
						title: m.data.title ?? m.metadata?.title ?? "",
						modelId: (model && typeof model === "object") ? model.id : (model ?? m.metadata?.modelId),
						thinkingLevel: m.data.thinkingLevel ?? m.metadata?.thinkingLevel,
					};
					jsonl = JSON.stringify(meta) + "\n" + messages.map((x) => JSON.stringify(x)).join("\n") + "\n";
				}
				if (jsonl) {
					// NON-REGRESSION GUARD (2026-10-22 lost-message postmortem): the client's
					// localStorage copy can be FROZEN by the ~5MB quota (stale metadata +
					// stale messages) — a stale push used to OVERWRITE the hub's
					// authoritative mirror and permanently drop newer turns (the mirror
					// carried stale metadata while holding newer messages). A client put may
					// only move the mirror FORWARD (>= current messageCount). Hub-initiated
					// shrinks (rewrite/compact) bypass this path — the hub persists directly.
					try {
						const cur = await storeOp("meta", { id });
						const curCount = cur?.messageCount ?? cur?.metadata?.messageCount ?? 0;
						const incomingCount = (m.data && Array.isArray(m.data.messages)) ? m.data.messages.length : Math.max(0, jsonl.split("\n").length - 2);
						if (cur && incomingCount < curCount) {
							safeSend(ws, { type: "put-rejected", id, reason: `stale client copy (${incomingCount} < ${curCount} messages) — server mirror kept` });
							return; // (not break — we're inside a try inside the case block)
						}
						// COMPACTED-MIRROR GUARD (user report 2026-10-23): after a hub-side
						// compact the mirror STARTS with the compaction summary, so its count
						// is SMALLER — the count guard above would happily accept a stale
						// PRE-compact client copy (more messages!) and resurrect the old
						// transcript. A put onto a compacted mirror must also START with the
						// summary; anything else is a pre-compact stale copy → reject.
						if (cur?.firstIsSummary && Array.isArray(m.data?.messages) && m.data.messages.length > 0 && !m.data.messages[0]?.isCompactionSummary) {
							safeSend(ws, { type: "put-rejected", id, reason: "pre-compact stale copy (mirror is compacted; your copy predates it) — resyncing from server" });
							return;
						}
					} catch { /* meta probe failure → allow (fail open for new sessions) */ }
					await storeOp("put", { id, jsonl });
					broadcastSessions().catch(() => {});
					pushWatched(id).catch(() => {});
				}
			} else if (m.type === "get" && SESSION_ID_RE.test(id)) {
				const j = await storeOp("get", { id });
				// worker returns {jsonl, metadata, messages} — expose as data:{messages} for clients.
				// jsonl is NOT sent: the client only reads data/metadata, and it carried a second, raw
				// copy of every inline image — the biggest egress leak in the app (2026-10-25).
				if (j) safeSend(ws, { type: "session", id, data: { messages: agentHub.redactMessages(j.messages, id) }, metadata: j.metadata });
			} else if (m.type === "watch" && SESSION_ID_RE.test(id)) {
				client.watch.add(id);
				pushWatched(id).catch(() => {});
			} else if (m.type === "delete" && SESSION_ID_RE.test(id)) {
				await storeOp("delete", { id });
				broadcastSessions().catch(() => {});
			}
		})().catch((err) => { console.error("[sync] error:", err.message); safeSend(ws, { type: "error", id: m.id, error: err.message }); });
	});
	ws.on("close", () => syncClients.delete(client));
	ws.on("error", () => syncClients.delete(client));
}

function agentConn(ws) {
	console.log("[agent-ws] client connected");
	let currentSession = null;
	// ATTACH GENERATION (2026-12-22 review, P0): message handlers run CONCURRENTLY — a second
	// attach while the first is still awaiting storeOp would otherwise let the first handler's
	// continuation run against the NEW currentSession and initialize it with the OLD session's
	// messages (permanent transcript pollution). Every await below re-checks the generation.
	let attachGen = 0;
	// per-CONNECTION reduction state (two devices on one session may want different modes).
	// `null` config ⇒ pass-through, i.e. today's behaviour, at the cost of one `if` per frame.
	const reduction = { cfg: null, reducer: createStreamReducer(null) };
	ws.on("message", async (raw) => {
		let m;
		try { m = JSON.parse(raw.toString()); } catch { return; }
		try {
			switch (m.type) {
				case "attach": {
					if (currentSession) detachAgentClient(currentSession, ws);
					currentSession = String(m.sessionId || "").slice(0, 80) || crypto.randomUUID();
					const sessionId = currentSession; // captured: the shared binding moves under concurrent frames (see attachGen)
					const gen = ++attachGen;
					attachAgentClient(sessionId, ws);
					// A NEW SESSION IS A BOUNDARY: reset the per-connection reducer, or the first message_start
					// in the new session would flush the OLD session's held text (tagged with the new id) into
					// the chat (review report.md M2, 2026-10-27). Seeding happens right after the attach
					// snapshot is delivered (below), synchronously enough that no event can slip in between.
					if (ws.__reducer?.enabled) {
						ws.__reducer.reset();
						ws.__reducer.seed(agentHub.streamingSnapshot(sessionId));
					}
					agentHub.emitRuntime(sessionId); // clients count changed (fable5) — MUST go through the hub so seq advances
					// ALWAYS ensure the hub session exists — fresh sessions have no store
					// entry, and set-thinking/prompt assume a registered agent (2026-10-21)
					try {
						const prev = await storeOp("get", { id: sessionId });
						if (gen !== attachGen || currentSession !== sessionId) break; // superseded by a newer attach — discard this stale continuation
						if (prev?.messages && prev?.metadata) {
						agentHub.getSession(sessionId, {
							modelId: prev.metadata.modelId,
							thinkingLevel: prev.metadata.thinkingLevel,
							title: prev.metadata.title,
							messages: prev.messages,
							rewriteSeq: prev.metadata.rewriteSeq,
							rewrittenFrom: prev.metadata.rewrittenFrom,
						});
						} else {
						// fresh session: honor the client's chosen model/effort (grok r3:
						// otherwise the UI shows model A while the first prompt runs model B)
						agentHub.getSession(sessionId, { modelId: m.modelId, thinkingLevel: m.thinkingLevel });
						}
					} catch (err) { console.warn("[agent-ws] cold-load:", err.message); }
					// TAIL-FIRST ATTACH (2026-10-24): a client that advertises tailFirst gets
					// the last ~512KB + a sparse envelope (fromSeq/messageCount) and backfills
					// the prefix via /range into IDB — instead of every attach shipping 2-7MB.
					// attach() now hydrates the entry itself before snapshotting (2026-10-24) —
					// await it so the first frame can never be an empty pre-hydration state
					// RETENTION BEFORE THE SNAPSHOT (grok pre-restart review 2026-10-31): attach redacts, and
					// redaction is what writes media blobs — so the device's choice must be in force first.
					// The client sends it with the attach frame (and re-sends it on every state frame).
					if (m.imageRetention) ws.__mediaRetention = m.imageRetention === "browser" ? "browser" : "server";
					if (ws.__mediaRetention) agentHub.setMediaRetention(sessionId, socketId(ws), ws.__mediaRetention);
					// sender guard: a superseded attach's hub callback must not bleed the old session's
					// frames into a socket that has moved on (the hub may keep the subscription until the
					// session is discarded — this check makes that harmless)
					await agentHub.attach(sessionId, (msg) => { if (currentSession === sessionId) safeSend(ws, msg); }, { tailFirst: !!m.tailFirst, haveTo: Number(m.haveTo) || 0 });
					break;
				}
				case "prompt": {
					if (!currentSession) { safeSend(ws, { type: "error", error: "attach first" }); break; }
					// images: ImageContent parts from the composer — either inline base64, or a `hash` that
					// the BINARY media store resolves (user design 2026-10-25: the composer posts the encoded
					// bytes and references them). A part whose bytes are gone is REPORTED, never dropped
					// silently (grok review 2026-10-25, blocker 5).
					const { images, missing } = hydratePromptImages(m.images);
					if (missing.length) safeSend(ws, { type: "note", id: m.id, note: `${missing.length} image(s) are no longer on the server — re-attach them to resend` });
					// id echoes on the accepted reply so the composer can restore text on a reject
					agentHub.prompt(currentSession, String(m.content || ""), images?.length ? images : undefined)
						.then((r) => safeSend(ws, { type: "accepted", id: m.id, ...r }))
						.catch((err) => safeSend(ws, { type: "error", id: m.id, error: err.message }));
					break;
				}
				case "steer": {
					// mid-run send: the client explicitly asks to HOLD this message until
					// the current thinking/toolcall completes (grok review P1: a prompt
					// here would misroute post-Stop sends into leftover steers)
					if (!currentSession) { safeSend(ws, { type: "error", error: "attach first" }); break; }
					const { images, missing } = hydratePromptImages(m.images);
					if (missing.length) safeSend(ws, { type: "note", id: m.id, note: `${missing.length} image(s) are no longer on the server — re-attach them to resend` });
					agentHub.steer(currentSession, String(m.content || ""), images?.length ? images : undefined)
						.then((r) => safeSend(ws, { type: "accepted", id: m.id, ...r }))
						.catch((err) => safeSend(ws, { type: "error", id: m.id, error: err.message }));
					break;
				}
				case "abort":
					if (currentSession) agentHub.abort(currentSession);
					break;
				// ── PEERS (plan-subagents.md M2): ONE verb set for status + control. The UI calls these; the
				// parent AGENT reaches the same hub methods through the `subagent` tool. Mutating verbs are
				// actor-scoped to the attached session (C15), so an open peer panel cannot steer itself.
				case "peers": {
					if (!currentSession) { safeSend(ws, { type: "error", id: m.id, error: "attach first" }); break; }
					safeSend(ws, { type: "peers", id: m.id, sessionId: currentSession, peers: agentHub.peersOf(currentSession), budget: agentHub.remainingPeerBudget(currentSession) });
					break;
				}
				case "peer": {
					if (!currentSession) { safeSend(ws, { type: "error", id: m.id, error: "attach first" }); break; }
					agentHub.controlPeer(currentSession, String(m.peerId || ""), String(m.action || "status"), { text: m.text, reason: m.reason })
						.then((r) => safeSend(ws, { type: "peer-result", id: m.id, peerId: m.peerId || null, action: m.action || null, ...r, peers: agentHub.peersOf(currentSession) }))
						.catch((err) => safeSend(ws, { type: "error", id: m.id, error: err.message }));
					break;
				}
				case "retry": {
					// RETRY (2026-10-23, user request): resume a FAILED run at the failure
					// point — the hub drops the 429/error message and continues the SAME
					// transcript (pi agent.continue()), so the user turn appears exactly
					// once and tool calls that already completed are not re-run. Parked
					// versions survive (an ✎ edit whose resubmit hit a 429 keeps its delta).
					// Reply is an ack: the run streams as normal agent events (like prompt).
					if (!currentSession) { safeSend(ws, { type: "error", id: m.id, error: "attach first" }); break; }
					safeSend(ws, { type: "retried", id: m.id, ok: true });
					agentHub.retry(currentSession, { reason: m.reason === "auto" ? "auto" : "manual" })
						.then((r) => { if (r && r.ok === false) safeSend(ws, { type: "error", id: m.id, error: r.reason }); })
						.catch((err) => safeSend(ws, { type: "error", id: m.id, error: err.message }));
					break;
				}
				case "set-auto-retry": {
					// client setting (Settings → Retry): pushed on every (re)attach + change
					const cfg = agentHub.setAutoRetry({ enabled: !!m.enabled, attempts: m.attempts, delayMs: m.delayMs, maxDelayMs: m.maxDelayMs });
					safeSend(ws, { type: "auto-retry", id: m.id, ...cfg });
					break;
				}

				case "setDataReduction": {
					// client setting (Settings → Data use): stream coalescing for THIS connection only
					// (plan §2.3). OFF by default — a client that never sends this keeps live streaming,
					// and an unknown mode falls back to live rather than to a stronger reduction.
					reduction.cfg = normalizeReductionConfig(m, m?.net === "lan" || m?.net === "metered" ? m.net : "wan");
					// SEED from the in-flight snapshot: this client already has the full text from the state
					// frame it attached with, and a reducer starting at 0 would truncate it backwards
					// (grok review 2026-10-25, blocker 3).
					reduction.reducer = createStreamReducer(reduction.cfg, { seed: agentHub.streamingSnapshot(currentSession) });
					ws.__reducer = reduction.reducer; // the broadcast loop reads it per socket
					// TIME-BASED rules need a driver (review report.md H2): without a tick, held text only leaves
					// on the next delta or the block end, so a slow provider shows "thinking…" past the promised
					// ceiling. One interval per opted-in socket; cleared on close.
					if (!ws.__reducerTimer && reduction.reducer.enabled) {
						ws.__reducerTimer = setInterval(() => {
							try {
								const out = ws.__reducer?.tick?.(Date.now());
								if (!out || ws.readyState !== 1) return;
								for (const f of Array.isArray(out) ? out : [out]) ws.send(JSON.stringify({ type: "agent", sessionId: f.sessionId, ...f }));
							} catch { /* socket gone */ }
						}, 250);
						ws.__reducerTimer.unref?.();
					}
					// RETENTION rides along with the same setting, but it is PER SESSION and PER SOCKET
					// (external review I3, 2026-10-28): the old code assigned the hub-wide flag here, so the
					// last device to attach decided for every session and the value stuck after it left. The
					// vote is remembered on the socket and re-applied on attach; "browser" wins while present.
					ws.__mediaRetention = m?.imageRetention === "browser" ? "browser" : "server";
					if (currentSession) agentHub.setMediaRetention(currentSession, socketId(ws), ws.__mediaRetention);
					safeSend(ws, {
						type: "data-reduction", id: m.id, ok: true, enabled: reduction.reducer.enabled,
						streamMode: reduction.cfg?.streamMode ?? "live",
						kinds: reduction.cfg ? Object.fromEntries(Object.entries(reduction.cfg.kinds).map(([k, v]) => [k, v.mode])) : {},
					});
					console.log(`[data-reduction] ${currentSession || "-"} ${describeReduction(reduction.reducer.stats(), reduction.cfg)}`);
					break;
				}

				case "cancel-retry": {
					// auto-retry UI (2026-10-24): cancel THIS pending retry only — auto-retry
					// stays enabled. Attach-gated like retry (acts on the current session).
					if (!currentSession) { safeSend(ws, { type: "error", id: m.id, error: "attach first" }); break; }
					safeSend(ws, { type: "retry-cancelled", id: m.id, ...agentHub.cancelPendingRetry(currentSession) });
					break;
				}
				case "fork": {
					// llama.cpp-webui-style fork: clone the transcript prefix into a NEW
					// session (original untouched); the client navigates to the new id
					if (!currentSession) { safeSend(ws, { type: "error", id: m.id, error: "attach first" }); break; }
					try {
						const r = await agentHub.forkSession(currentSession, Number(m.keepCount));
						safeSend(ws, { type: "forked", id: m.id, ...r });
					} catch (err) { safeSend(ws, { type: "error", id: m.id, error: err.message }); }
					break;
				}
				case "rewrite": {
					// linear-model message edit: park the removed tail as a VERSION delta,
					// then truncate the transcript to the prefix; all attached devices
					// resynchronize via the hub's broadcastState
					if (!currentSession) { safeSend(ws, { type: "error", id: m.id, error: "attach first" }); break; }
					try {
						const r = agentHub.rewriteSession(currentSession, Number(m.keepCount));
						safeSend(ws, { type: "rewritten", id: m.id, ...r });
					} catch (err) { safeSend(ws, { type: "error", id: m.id, error: err.message }); }
					break;
				}
				case "versions": {
					// meta list of this session's saved deltas (no bodies)
					if (!currentSession) { safeSend(ws, { type: "error", id: m.id, error: "attach first" }); break; }
					try {
						const versions = await agentHub.listVersions(currentSession);
						safeSend(ws, { type: "versions-list", id: m.id, versions });
					} catch (err) { safeSend(ws, { type: "error", id: m.id, error: err.message }); }
					break;
				}
				case "restore-version": {
					// swap a saved tail back into the active transcript (hub-side, so the
					// put guards don't apply); the replaced tail is captured first
					if (!currentSession) { safeSend(ws, { type: "error", id: m.id, error: "attach first" }); break; }
					try {
						const r = await agentHub.restoreVersion(currentSession, Number(m.vid));
						safeSend(ws, { type: "version-restored", id: m.id, ...r });
					} catch (err) { safeSend(ws, { type: "error", id: m.id, error: err.message }); }
					break;
				}
				case "edit-commit": {
					// inline edit save (llama.cpp-webui parity): version-park the old tail,
					// truncate to the prefix, re-prompt with the edited text
					if (!currentSession) { safeSend(ws, { type: "error", id: m.id, error: "attach first" }); break; }
					try {
						const r = await agentHub.editCommit(currentSession, Number(m.index), String(m.text || ""));
						safeSend(ws, { type: "edit-committed", id: m.id, ...r });
					} catch (err) { safeSend(ws, { type: "error", id: m.id, error: err.message }); }
					break;
				}
				case "compact": {
					// /compact (pi parity): summarize older history, keep the recent tail.
					// Long (LLM call) — the reply lands when compaction finishes; the hub
					// rejects prompts/steers with "compaction in progress" meanwhile.
					if (!currentSession) { safeSend(ws, { type: "error", id: m.id, error: "attach first" }); break; }
					try {
						const r = await agentHub.compactSession(currentSession, { keepRecentTokens: Number(m.keepRecentTokens) || 20000 });
						safeSend(ws, { type: "compacted", id: m.id, ...r });
					} catch (err) { safeSend(ws, { type: "error", id: m.id, error: err.message }); }
					break;
				}
				case "steering-cancel": {
					// ✎/✕ on the pending-steering chip: pull the held message back (edit
					// pre-fills the composer client-side; cancel just drops it)
					const ok = currentSession ? agentHub.cancelSteering(currentSession) : false;
					safeSend(ws, { type: "steering-cancelled", ok });
					break;
				}
				case "set-model": {
					if (!currentSession) break;
					// provider travels with the id: the same model id can exist under several
					// providers (models-store collisions) — the hub prefers it, then falls back
					// to the provider that has a key
					const ok = agentHub.setModel(currentSession, String(m.modelId || ""), m.provider ? String(m.provider) : undefined);
					safeSend(ws, { type: "model-set", ok, modelId: m.modelId, provider: m.provider ? String(m.provider) : undefined });
					break;
				}
				case "set-thinking": {
					if (currentSession) agentHub.setThinkingLevel(currentSession, String(m.level || "high").slice(0, 12));
					break;
				}
				case "ping": safeSend(ws, { type: "pong" }); break;
				default: safeSend(ws, { type: "error", error: "unknown: " + (m?.type || "?") });
			}
		} catch (err) {
			console.error("[agent-ws] handler error:", err.message);
			safeSend(ws, { type: "error", id: m.id, error: err.message });
		}
	});
	const dropSocket = () => {
		clearInterval(ws.__reducerTimer); ws.__reducerTimer = null;
		agentHub.clearMediaRetention(socketId(ws)); // this device's image-retention vote dies with it
		if (currentSession) { detachAgentClient(currentSession, ws); agentHub.emitRuntime(currentSession); }
	};
	ws.on("close", dropSocket);
	ws.on("error", dropSocket);
}

function attachAgentClient(sessionId, ws) {
	if (!agentClients.has(sessionId)) agentClients.set(sessionId, new Set());
	agentClients.get(sessionId).add(ws);
}
function detachAgentClient(sessionId, ws) {
	agentClients.get(sessionId)?.delete(ws);
	if (agentClients.get(sessionId)?.size === 0) agentClients.delete(sessionId);
}

// --- agent REST endpoints ------------------------------------------------------
app.post("/api/agent/prompt", async (c) => {
	try {
		const body = await c.req.json();
		const sessionId = String(body?.sessionId || "");
		const content = String(body?.content || "");
		if (!sessionId || !content) return c.json({ error: "sessionId and content required" }, 400);
		const result = await agentHub.prompt(sessionId, content);
		return c.json(result);
	} catch (err) { return c.json({ error: err.message }, 500); }
});
app.post("/api/agent/abort", async (c) => {
	try { const body = await c.req.json(); agentHub.abort(String(body?.sessionId || "")); return c.json({ ok: true }); }
	catch (err) { return c.json({ error: err.message }, 500); }
});
app.post("/api/agent/model", async (c) => {
	try {
		const body = await c.req.json();
		const ok = agentHub.setModel(String(body?.sessionId || ""), String(body?.modelId || ""), body?.provider ? String(body.provider) : undefined);
		return c.json({ ok });
	} catch (err) { return c.json({ error: err.message }, 500); }
});
app.post("/api/agent/thinking", async (c) => {
	try {
		const body = await c.req.json();
		agentHub.setThinkingLevel(String(body?.sessionId || ""), String(body?.level || "high"));
		return c.json({ ok: true });
	} catch (err) { return c.json({ error: err.message }, 500); }
});
// STRANDED-SESSION LOOKUP (2026-10-23 mobile incident): a device can stay pinned
// (via URL/bookmark) to a session whose conversation CONTINUED under a new id —
// server-restart reseed, client migration, etc. — with an identical title. When
// the opened transcript ends aborted/error, the client asks here whether a newer
// same-title session with MORE messages continues it.
app.get("/api/agent/continuation/:id", async (c) => {
	try {
		const id = c.req.param("id");
		let meta = null;
		const entry = agentHub.sessions.get(id);
		if (entry) {
			meta = { title: entry.title, createdAt: entry.createdAt, messageCount: entry.agent.state.messages.length };
		}
		if (!meta?.title) {
			const m = await storeOp("meta", { id });
			if (m?.metadata) meta = { title: m.metadata.title, createdAt: m.metadata.createdAt, messageCount: m.metadata.messageCount ?? 0 };
		}
		if (!meta?.title) return c.json({ continuation: null });
		const all = await storeOp("list", {});
		const cands = (all || []).filter((s) => s && s.id !== id && s.title === meta.title
			&& new Date(s.createdAt || 0) > new Date(meta.createdAt || 0)
			&& (s.messageCount || 0) > (meta.messageCount || 0));
		cands.sort((a, b) => String(b.lastModified || "").localeCompare(String(a.lastModified || "")));
		const best = cands[0] || null;
		return c.json({ continuation: best ? { id: best.id, title: best.title, messageCount: best.messageCount, lastModified: best.lastModified } : null });
	} catch (err) { return c.json({ error: err.message }, 500); }
});
// EGRESS MEDIA (user design 2026-10-25): the BINARY bytes behind an image part, content-addressed by
// sha256. Sits under /api/* so it inherits the SAME auth gate as everything else — a hash is an
// address, never a capability. Immutable + private caching: the browser renders an image once and
// never re-downloads it (that is what makes a warm reopen cost 0 bytes). NO Content-Encoding: the
// image is already encoded and gz/br on image bytes measured ~0% (`tests/image-compression.test.mjs`),
// so a second pass would only cost CPU and a copy.
app.get("/api/agent/session/:id/media/:hash", (c) => {
	const hash = c.req.param("hash");
	if (!isMediaHash(hash)) return c.json({ error: "bad hash" }, 400);
	const entry = agentHub.getMedia(hash);
	if (!entry) return c.json({ error: "not found" }, 404);
	return c.body(entry.bytes, 200, {
		"Content-Type": entry.mimeType || "application/octet-stream",
		"Content-Length": String(entry.bytes.length),
		"Cache-Control": "private, max-age=31536000, immutable",
		// (neon review) the store never trusts a declared mime (SVG lands as octet-stream) — nosniff
		// makes that a forced download, closing the same-origin rendered-document XSS route
		"X-Content-Type-Options": "nosniff",
	});
});

// BINARY IMAGE UPLOAD (user design 2026-10-25): the browser posts the bytes it already encoded
// (resize + webp), so no base64 ever travels up and nothing raw is ever stored. The body IS the
// image; the content-type is its mime. Auth comes from the /api/* gate like every other route.
// Returns just the content address — the prompt frame then references it by hash.
app.post("/api/agent/session/:id/media", async (c) => {
	try {
		const mimeType = String(c.req.header("content-type") || "").split(";")[0].trim().toLowerCase();
		if (!/^image\//.test(mimeType)) return c.json({ error: "only image/* bodies (set Content-Type)" }, 415);
		// cap BEFORE buffering (grok review 2026-10-25): arrayBuffer() on a 200MB body would allocate it
		const declared = Number(c.req.header("content-length") || 0);
		if (!declared || declared > MAX_IMAGE_UPLOAD) return c.json({ error: `image must declare a Content-Length <= ${Math.round(MAX_IMAGE_UPLOAD / 1048576)}MB` }, 413);
		const buf = Buffer.from(await c.req.arrayBuffer());
		if (!buf.length) return c.json({ error: "empty body" }, 400);
		if (buf.length > MAX_IMAGE_UPLOAD) return c.json({ error: `image too large (>${Math.round(MAX_IMAGE_UPLOAD / 1048576)}MB)` }, 413);
		// RETENTION (Settings → Data use): "server" (default) persists the blob on disk, "browser" keeps
		// it in memory only — the client holds its own copy in IDB and re-uploads if a restart lost it.
		// Header first, query as the fallback (so a curl test can pick it too).
		const retention = String(c.req.header("x-pi-media-retention") || c.req.query("retention") || "server").toLowerCase();
		const persist = retention !== "browser" && retention !== "memory";
		const stored = agentHub.putMedia(buf, mimeType, { persist });
		if (!stored) return c.json({ error: "empty body" }, 400);
		return c.json({ hash: stored.hash, mimeType, bytes: stored.bytes, persisted: stored.persisted });
	} catch (err) { return c.json({ error: err.message }, err.status || 500); } // (neon fix-diff review) the store attaches 415/400/413 — surface them
});

app.get("/api/agent/session/:id", async (c) => {
	try {
		const id = c.req.param("id");
		// ?meta=1 (tail-first plan): metadata ONLY — the open-session flow just needs
		// existence + counts; shipping the full 2-7.3MB body for a boolean was waste
		const metaOnly = c.req.query("meta") === "1";
		if (!agentHub.has(id)) {
			const stored = await storeOp("get", { id });
			if (stored?.metadata && stored?.messages) {
				agentHub.getSession(id, { modelId: stored.metadata.modelId, thinkingLevel: stored.metadata.thinkingLevel, title: stored.metadata.title, messages: stored.messages, rewriteSeq: stored.metadata.rewriteSeq, rewrittenFrom: stored.metadata.rewrittenFrom });
			}
		}
		if (metaOnly) {
			const st = agentHub.getState(id);
			return c.json({
				sessionId: id,
				exists: !!st.exists,
				messageCount: Array.isArray(st.messages) ? st.messages.length : 0,
				rewriteSeq: st.rewriteSeq ?? 0,
				rewrittenFrom: st.rewrittenFrom ?? 0,
			});
		}
		const state = agentHub.getState(id);
		const payload = JSON.stringify({ sessionId: id, ...state });
		// wire compression (transfer plan, 2026-10-24): these bodies reach 2-7.3MB
		// and the browser decompresses Content-Encoding natively — zero client code
		const accept = c.req.header("accept-encoding") || "";
		if (Buffer.byteLength(payload, "utf8") > 2048 && /gzip/.test(accept)) { // bytes, not UTF-16 units
			return c.body(zlib.gzipSync(payload), 200, { "Content-Type": "application/json", "Content-Encoding": "gzip", Vary: "Accept-Encoding" });
		}
		return c.body(payload, 200, { "Content-Type": "application/json", Vary: "Accept-Encoding" });
	} catch (err) { return c.json({ error: err.message }, 500); }
});

// WHOLE-SESSION FIND (user request 2026-10-28): the browser holds only a tail-first
// window + a display gate, so an in-page find would silently miss most of a large
// conversation. The scan runs over the SAME array `/range` serves from — the hub's live
// transcript when the session is attached, the JSONL mirror when it is cold — so every
// hit's `seq` is directly usable by `/range` for the jump. One-shot JSON (a 7MB scan is
// nothing next to a bad jump); the client owns the hit list and the jump.
app.get("/api/agent/session/:id/search", async (c) => {
	try {
		const id = c.req.param("id");
		if (!SESSION_ID_RE.test(String(id || ""))) return c.json({ error: "bad session id" }, 400);
		const q = c.req.query("q") ?? "";
		if (!String(q).trim()) return c.json({ error: "q required" }, 400);
		const limit = Math.max(1, Math.min(MAX_LIMIT, Number(c.req.query("limit")) || DEFAULT_LIMIT));
		const afterSeq = Number(c.req.query("afterSeq"));
		const live = agentHub.has(id);
		let messages = [];
		let rewriteSeq = null;
		if (live) {
			// NO redaction needed: only text snippets leave here (no images, no media hashes)
			const range = agentHub.getRange(id, {});
			if (!range) return c.json({ error: "session not found" }, 404);
			messages = range.messages;
			rewriteSeq = range.rewriteSeq;
		} else {
			const stored = await storeOp("get", { id });
			if (!stored) return c.json({ error: "session not found" }, 404);
			messages = Array.isArray(stored.messages) ? stored.messages : [];
		}
		const all = searchMessages(messages, q, { limit: Number.isFinite(afterSeq) && afterSeq >= 0 ? MAX_LIMIT : limit });
		const hits = Number.isFinite(afterSeq) && afterSeq >= 0 ? all.hits.filter((h) => h.seq > afterSeq).slice(0, limit) : all.hits;
		return c.json({
			q: all.q,
			source: live ? "live" : "jsonl",
			rewriteSeq,                 // hub generation; null for a mirror read (no live entry)
			messageCount: all.messageCount,
			scanned: all.scanned,       // user/assistant messages actually searched
			truncated: all.truncated,
			hits,
		}, 200, { "Cache-Control": "no-cache" });
	} catch (err) {
		console.error("[pi-web] session search failed:", err?.message || err);
		return c.json({ error: String(err?.message || err) }, 500);
	}
});

// RANGE endpoint (tail-first client cache, 2026-10-24): a seq window of the
// CURRENT transcript, raw application/gzip so the client can put the SAME
// bytes into IndexedDB and DecompressionStream them on read (Content-Encoding
// would strip gzip before JS). X-headers carry the cache identity.
app.get("/api/agent/session/:id/range", async (c) => {
	try {
		const id = c.req.param("id");
		if (!agentHub.has(id)) {
			const stored = await storeOp("get", { id });
			if (stored?.metadata && stored?.messages) {
				agentHub.getSession(id, { modelId: stored.metadata.modelId, thinkingLevel: stored.metadata.thinkingLevel, title: stored.metadata.title, messages: stored.messages, rewriteSeq: stored.metadata.rewriteSeq, rewrittenFrom: stored.metadata.rewrittenFrom });
			}
		}
		const tailBytes = Number(c.req.query("tailBytes")) || 0;
		let fromSeq = Number(c.req.query("fromSeq")) || 0;
		let toSeq = c.req.query("toSeq") ? Number(c.req.query("toSeq")) : Infinity;
		if (tailBytes > 0) {
			// tail: walk backwards accumulating serialized size (server-side mirror
			// of the hub's attach tail slice)
			const st = agentHub.getState(id);
			const msgs = st.exists ? st.messages : [];
			let acc = 0, from = msgs.length;
			while (from > 0 && (acc < tailBytes || from === msgs.length)) {
				from--;
				try { acc += JSON.stringify(msgs[from]).length; } catch { acc += 256; }
			}
			fromSeq = from;
			toSeq = Infinity;
		}
		// cap uncompressed JSON at 1MB per response — KEEP THE HIGH END (grok review
		// 01a16a54): expand/tail windows must stay ADJACENT to the loaded tail
		// (filledFrom). Dropping low seqs (not high) prevents seq gaps next to the
		// dense window. At least one message is always kept.
		const range = agentHub.getRange(id, { fromSeq, toSeq });
		if (!range) return c.json({ error: "session not found" }, 404);
		// WINDOW PLANNING (review 2026-10-25): the budget walk, the user-turn walk and
		// the C4 chunk snapping all live in ONE pure, unit-tested place
		// (lib/range-window.mjs) — both reviewers found bounds bugs in the inline copy
		// that no test could see. Contract: fromSeq <= start <= end <= min(toSeq, count),
		// and the headers below describe exactly the bytes in the slice.
		const { start, end } = planRangeWindow({ messages: range.messages, fromSeq: range.fromSeq, toSeq: range.toSeq, messageCount: range.messageCount });
		// EGRESS REDACTION on the BACKFILL path too (review report.md H1, 2026-10-27): this was the one
		// egress that still shipped inline image base64 — and it is exactly the path a warm client uses
		// to fill its prefix (fillWindow -> IDB), so the image win was not achieved end-to-end. Redacting
		// after the window is computed keeps the seq accounting intact (ids/seqs are untouched).
		const rawSlice = start >= end ? [] : range.messages.slice(start - range.fromSeq, end - range.fromSeq);
		const slice = rawSlice.length ? agentHub.redactMessages(rawSlice, id) : rawSlice;
		const ndjson = slice.map((m) => JSON.stringify(m)).join("\n");
		// 204 MUST NOT carry a body (RFC 9110) — the headers alone describe the empty
		// window, and the client keys its "nothing more to load" decision off re <= rs.
		const gz = slice.length === 0 ? null : zlib.gzipSync(ndjson);
		return c.body(gz, slice.length === 0 ? 204 : 200, {
			"Content-Type": "application/x-ndjson",
			"X-Pi-Encoding": "gzip",
			"X-Session-Mutate-Epoch": String(range.rewriteSeq),
			"X-Session-Message-Count": String(range.messageCount),
			"X-Range-From-Seq": String(start),
			"X-Range-To-Seq": String(end),
			"X-Rewritten-From": String(range.rewrittenFrom),
			Vary: "Accept-Encoding",
		});
	} catch (err) { return c.json({ error: err.message }, 500); }
});
app.post("/api/agent/session", async (c) => {
	try {
		const body = await c.req.json();
		const sessionId = String(body?.sessionId || crypto.randomUUID());
		const messages = Array.isArray(body?.messages) ? body.messages : undefined;
		agentHub.getSession(sessionId, { modelId: body?.modelId, thinkingLevel: body?.thinkingLevel, title: body?.title, messages });
		if (messages?.length) agentHub.persistSession(sessionId, true); // migrate a local-only copy (grok r3 Q2)
		return c.json({ sessionId });
	} catch (err) { return c.json({ error: err.message }, 500); }
});
// delete-side hook: a session deleted on any device must not resurrect via a
// later hub persist — abort a live run, drop the in-memory entry, tombstone id
app.post("/api/agent/discard", async (c) => {
	try {
		const body = await c.req.json();
		agentHub.discard(String(body?.sessionId || ""));
		return c.json({ ok: true });
	} catch (err) { return c.json({ error: err.message }, 500); }
});

// --- SSE: live agent events per session ---------------------------------------
app.get("/api/agent/events", async (c) => {
	const sessionId = c.req.query("session") || "";
	if (!sessionId) return c.json({ error: "session required" }, 400);
	if (!agentHub.has(sessionId)) {
		const stored = await storeOp("get", { id: sessionId });
		if (stored?.metadata && stored?.messages) {
			agentHub.getSession(sessionId, { modelId: stored.metadata.modelId, thinkingLevel: stored.metadata.thinkingLevel, title: stored.metadata.title, messages: stored.messages });
		}
	}
	const stream = new ReadableStream({
		start(controller) {
			const encoder = new TextEncoder();
			const send = (data) => { try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`)); } catch {} };
			const state = agentHub.getState(sessionId);
			send({ type: "state", sessionId, ...state });
			const unsub = agentHub.onEvents(sessionId, (event) => send(event));
			c.req.raw.signal.addEventListener("abort", () => { unsub(); try { controller.close(); } catch {} });
		},
	});
	return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" } });
});


// --- session list REST ----------------------------------------------------------
app.get("/api/sessions", async (c) => {
	try {
		// ?kind=all includes peer (subagent) sessions — the peer panel and debugging use it
		const includePeers = ["all", "peer", "1"].includes(String(c.req.query("kind") || "").toLowerCase());
		return c.json({ sessions: await enrichedSessions({ includePeers }) });
	} catch (err) { return c.json({ error: err.message }, 500); }
});

// ── PEERS (plan-subagents.md M2): status + control over REST, same hub operations as the WS verbs ──
app.get("/api/agent/session/:id/peers", async (c) => {
	try {
		const id = c.req.param("id");
		return c.json({ peers: agentHub.peersOf(id), budget: agentHub.remainingPeerBudget(id) });
	} catch (err) { return c.json({ error: err.message }, 500); }
});
app.post("/api/agent/session/:id/peers/:peerId/:action", async (c) => {
	try {
		const id = c.req.param("id");
		const action = c.req.param("action");
		if (!["stop", "steer", "extend", "retry"].includes(action)) return c.json({ error: `unknown action "${action}"` }, 400);
		const body = await c.req.json().catch(() => ({}));
		const r = await agentHub.controlPeer(id, c.req.param("peerId"), action, { text: body?.text, reason: body?.reason });
		return c.json(r, r.ok ? 200 : 409);
	} catch (err) { return c.json({ error: err.message }, 500); }
});
app.get("/api/peer/roles", (c) => {
	// the role catalog (builtins + .pi/agents/*.md), so the UI can offer a role picker
	try { return c.json({ roles: peerIntegration.catalog(), dirs: peerIntegration.dirs(), enabled: peerIntegration.enabled }); }
	catch (err) { return c.json({ error: err.message }, 500); }
});
// PEER PROMPT PREVIEW + SET (user request 2026-12-2x: "I hope to append for test" → then "get api
// is for checking prompt not setting — how can i set prompt with it?").
//   GET  /api/pi/peer-prompt?role=reviewer            → the EXACT prompt a peer starts with + the
//                                                       current template + its source (env/file/builtin)
//   GET  /api/pi/peer-prompt?role=r&format=text       → text/plain of the prompt only
//   POST /api/pi/peer-prompt                          → SET: body {"prompt": "..."} or raw text/plain;
//                                                       multiline welcome; written to the template file
//                                                       the resolver reads (hot-reloaded, no restart)
//   DELETE /api/pi/peer-prompt                        → reset (remove the file → the built-in template)
// A set/refuse asymmetry is deliberate: when PI_WEB_PEER_TOOLS_PROMPT (literal env) shadows the
// file, writing one would be silently unread — refuse with 409 instead.
app.get("/api/pi/peer-prompt", (c) => {
	const name = String(c.req.query("role") || "reviewer");
	const preview = agentHub.peerPromptPreview(name);
	if (!preview) {
		return c.json({ error: `unknown role "${name}"`, available: peerIntegration.catalog().map((r) => r.name) }, 404);
	}
	if (c.req.query("format") === "text") return c.text(preview.prompt, 200, { "Cache-Control": "no-cache" });
	const info = peerToolsTemplateInfo(); // after the text branch — format=text never pays the stat
	return c.json({
		...preview,
		templateSource: info.source,
		templateFile: info.file,
		templateError: info.error || undefined,
		currentTemplate: info.text || DEFAULT_PEER_TOOLS_TEMPLATE,
		appendPrependsParentPrompt: preview.mode === "append" || undefined,
	}, 200, { "Cache-Control": "no-cache" });
});
app.post("/api/pi/peer-prompt", async (c) => {
	if (String(process.env.PI_WEB_PEER_TOOLS_PROMPT || "").trim()) {
		return c.json({ error: "PI_WEB_PEER_TOOLS_PROMPT (literal env) is set — it shadows the file, so a file write would be silently unread; unset the env var first" }, 409);
	}
	const file = process.env.PI_WEB_PEER_TOOLS_PROMPT_FILE || path.join(AGENT_DIR, "PEER_TOOLS_PROMPT.md");
	// (neon review) reject oversized bodies BEFORE buffering them (Content-Length is advisory but
	// present for every normal client; chunked bodies still hit the post-read check below)
	const declaredLen = Number(c.req.header("content-length") || 0);
	if (declaredLen > 65536 + 64) return c.json({ error: "prompt must be a string of ≤65536 chars" }, 413);
	const ct = String(c.req.header("content-type") || "").toLowerCase();
	let prompt = null;
	if (ct.includes("application/json")) {
		const body = await c.req.json().catch(() => null);
		if (!body || typeof body.prompt !== "string") return c.json({ error: 'body must be {"prompt": "..."} or raw text/plain' }, 400);
		prompt = body.prompt;
	} else {
		prompt = await c.req.text();
	}
	if (typeof prompt !== "string" || prompt.length > 65536) return c.json({ error: "prompt must be a string of ≤65536 chars" }, 400);
	// (neon review-adjacent) an ACCIDENTAL empty body must not silently delete the user's template —
	// reset is an explicit DELETE
	if (!prompt.trim()) return c.json({ error: "an empty prompt would reset the template — use DELETE /api/pi/peer-prompt to reset explicitly" }, 400);
	const normalized = prompt.replace(/\r\n/g, "\n");
	const tmp = `${file}.${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(tmp, normalized);
		fs.renameSync(tmp, file);
	} catch (err) {
		try { fs.unlinkSync(tmp); } catch { /* gone */ }
		return c.json({ error: `write failed: ${err?.message || err}` }, 500);
	}
	peerToolsTemplateCache = { key: null, text: null }; // force a fresh read on the next render
	return c.json({ ok: true, file, bytes: Buffer.byteLength(normalized), note: "peers spawned from now on use this template — GET ?format=text to verify the render" });
});
app.delete("/api/pi/peer-prompt", async (c) => {
	if (String(process.env.PI_WEB_PEER_TOOLS_PROMPT || "").trim()) {
		return c.json({ error: "PI_WEB_PEER_TOOLS_PROMPT (literal env) is set — unset it to fall back to the built-in" }, 409);
	}
	const file = process.env.PI_WEB_PEER_TOOLS_PROMPT_FILE || path.join(AGENT_DIR, "PEER_TOOLS_PROMPT.md");
	try {
		unlinkIfExists(file);
	} catch (err) {
		return c.json({ error: `reset failed (the old template is still active): ${err?.message || err}` }, 500);
	}
	peerToolsTemplateCache = { key: null, text: null };
	return c.json({ ok: true, reset: true, file });
});
app.post("/api/sessions", async (c) => {
	const sessionId = crypto.randomUUID();
	return c.json({ sessionId });
});

// static catch-all MUST be registered AFTER all /api routes (Hono matches in
// registration order — previously it shadowed /api/agent/* and /api/sessions GETs)
app.get("*", async (c) => {
	const rel = decodeURIComponent(new URL(c.req.url).pathname).replace(/^\/+/, "");
	if (rel === "api" || rel.startsWith("api/")) return c.text("not found", 404);
	const file = path.resolve(PUBLIC, rel);
	if (!file.startsWith(PUBLIC)) return c.text("forbidden", 403);
	try {
		const st = fs.statSync(file);
		const etag = `W/"${st.size}-${st.mtimeMs}"`;
		if (c.req.header("if-none-match") === etag) return c.body(null, 304, { ETag: etag, "Cache-Control": "no-cache" });
		const data = fs.readFileSync(file);
		const extra = {};
		const accept = c.req.header("accept-encoding") || "";
		if (data.length > 2048) {
			if (accept.includes("br") && fs.existsSync(file + ".br")) { body2(data, file + ".br", extra, "br"); }
			else if (accept.includes("gzip") && fs.existsSync(file + ".gz")) { body2(data, file + ".gz", extra, "gzip"); }
		}
		function body2(orig, compressedFile, hdrs, enc) {
			try { const cd = fs.readFileSync(compressedFile); return cd; } catch { return orig; }
		}
		let serveData = data;
		if (data.length > 2048) {
			const accept = c.req.header("accept-encoding") || "";
			if (accept.includes("br") && fs.existsSync(file + ".br")) { serveData = fs.readFileSync(file + ".br"); extra["Content-Encoding"] = "br"; }
			else if (accept.includes("gzip") && fs.existsSync(file + ".gz")) { serveData = fs.readFileSync(file + ".gz"); extra["Content-Encoding"] = "gzip"; }
		}
		return c.body(serveData, 200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache", ETag: etag, ...extra });
	} catch { return c.text("not found", 404); }
});

// --- server + upgrade routing ---------------------------------------------------
let serverInfoFile = null;
const httpServer = serve({ fetch: app.fetch, port: PORT, hostname: HOST }, (info) => {
	logBootMarker(info.port);
	console.log(`[pi-web] serving ${PUBLIC}`);
	console.log(`[pi-web] pi dir: ${PI_DIR}`);
	if (DOTENV_FILE) console.log(`[pi-web] config file: ${DOTENV_FILE}`);
	console.log(`[pi-web] sessions mirror: ${path.join(DATA_DIR, "sessions")} (worker thread)`);
	try {
		serverInfoFile = serverInfoPath(DATA_DIR, info.port);
		writeServerInfo(serverInfoFile, {
			kind: "pi-web-ui-server", version: 1, pid: process.pid, port: info.port, bootId: BOOT_ID,
			startedAt: new Date().toISOString(), execPath: process.execPath,
			script: IS_BUN_STANDALONE ? path.resolve(process.execPath) : path.resolve(process.argv[1] || path.join(__dirname, "server.mjs")), cwd: process.cwd(),
		});
		console.log(`[pi-web] pid:       ${process.pid} (boot ${BOOT_ID}; record ${serverInfoFile})`);
	} catch (err) {
		serverInfoFile = null;
		console.warn(`[pi-web] PID record unavailable (HTTP stop still works): ${err?.message || err}`);
	}
	const stopArgs = [
		info.port === 8787 ? "" : `--port ${info.port}`,
		DATA_DIR === path.join(__dirname, "data") ? "" : `--data-dir ${JSON.stringify(DATA_DIR)}`,
	].filter(Boolean).join(" ");
	const stopCommand = `npm run stop${stopArgs ? ` -- ${stopArgs}` : ""}`;
	const forceCommand = `npm run stop -- --force${stopArgs ? ` ${stopArgs}` : ""}`;
	if (IS_BUN_STANDALONE) console.log("[pi-web] stop:      Ctrl+C / SIGTERM (or authenticated POST /api/server/shutdown)");
	else console.log(`[pi-web] stop:      ${stopCommand}   (force: ${forceCommand})`);
	console.log(`[pi-web] log:       ${path.join(LOG_DIR, `server-${dayStamp()}.log`)}`);
	const nets = Object.values(os.networkInterfaces()).flat();
	const lan = nets.filter((n) => n && n.family === "IPv4" && !n.internal).map((n) => n.address);
	console.log(`[pi-web] open:      http://localhost:${info.port}`);
	for (const ip of lan) console.log(`[pi-web]      also: http://${ip}:${info.port}   (mobile / LAN)`);
	if (lan.length > 0) console.log(`[auth] non-loopback callers need the API token: ${AUTH_TOKEN_FILE} (localhost is exempt)`);
	console.log(`[auth] origin gate: ${ORIGIN_GATE}${ORIGIN_GATE === "auto" ? " (loopback peers only; remote peers need the token)" : ORIGIN_GATE === "strict" ? " (every peer)" : ""}`);
	if (ORIGIN_GATE === "off") console.warn("[auth] WARNING: PI_WEB_ORIGIN_GATE=off — a DNS-rebinding page (evil.com → 127.0.0.1) can read /api/sessions and friends with NO token. Use auto (default) unless you know why you need this.");
	if (ORIGIN_GATE === "off" && /^(0\.0\.0\.0|::|\*)$/.test(HOST)) console.warn(`[auth] WARNING: origin gate is off AND the server listens on ${HOST} — every interface is exposed without the rebinding defense.`);
}).on("upgrade", (req, socket, head) => {
	const { pathname } = new URL(req.url, "http://localhost");
	// ORDER mirrors the HTTP middleware: origin gate first (mode-aware), then the token
	// requirement — /ws/* carries session metadata + agent streams. Browsers ALWAYS send
	// Origin on WS handshakes and WS has no CORS, so a rebinding/foreign page is caught
	// here; a missing Origin (non-browser client) stays on the token gate. /ws/terminal
	// does its own check inside the hub (same predicate). Rejections are LOGGED — silent
	// 401/403 upgrades made the 2026-10-23 stranding incident hard to diagnose — and the
	// log prints the PATH only, never the query string that carries the WS token.
	if ((pathname === "/ws/sync" || pathname === "/ws/agent") && req.headers.origin && originGateApplies(req) && !browserOriginAllowed(req)) {
		console.log(`[ws] 403 upgrade rejected: ${pathname} origin=${String(req.headers.origin)} (not in Host allowlist; mode=${ORIGIN_GATE})`);
		socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); socket.destroy(); return;
	}
	if (!authorized(req)) {
		console.log(`[ws] 401 upgrade rejected: ${pathname} host=${req.headers.host} token=${requestToken(req) ? "present" : "missing"}`);
		socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); socket.destroy(); return;
	}
	if (pathname === "/ws/sync") wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
	else if (pathname === "/ws/agent") wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
	else if (pathname === "/ws/terminal") {
		// non-loopback peers already passed the token gate above; the hub enforces
		// the strict Origin allowlist + owns its own size-capped WSS
		terminalHub.handleUpgrade(req, socket, head);
	}
	else socket.destroy();
});

// --- graceful shutdown (HTTP / Ctrl+C / SIGTERM / stdin close) ------------------
// The HTTP response finishes BEFORE this runs. All triggers share one promise: a racing
// SIGINT/stdin-close/duplicate request is logged and joined, never an immediate exit(1).
// A single watchdog covers the WHOLE sequence (worker terminate included), not just store drain.
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const SHUTDOWN_TIMEOUT_MS = Math.max(1000, Math.min(120000, Number(process.env.PI_WEB_SHUTDOWN_TIMEOUT_MS) || 15000));
let shutdownPromise = null;
let shutdownReason = "idle";
let shutdownStage = "idle";

function cleanupServerInfo() {
	if (!serverInfoFile) return false;
	const file = serverInfoFile;
	serverInfoFile = null; // one attempt only; a newer server's record is never removed
	try { return removeServerInfo(file, { pid: process.pid, bootId: BOOT_ID }); }
	catch (err) { console.warn(`[shutdown] PID record cleanup failed: ${err?.message || err}`); return false; }
}

function scheduleShutdownAfterResponse(outgoing) {
	let scheduled = false;
	const schedule = () => {
		if (scheduled) return;
		scheduled = true;
		setImmediate(() => void shutdown("HTTP /api/server/shutdown"));
	};
	if (outgoing?.once) {
		outgoing.once("finish", schedule);
		outgoing.once("close", schedule); // client disconnect after acceptance still permits shutdown
	} else setTimeout(schedule, 50); // non node-server test adapters
}

function shutdown(reason) {
	if (shutdownPromise) {
		console.log(`[shutdown] duplicate trigger ignored: ${reason} (${shutdownReason}, stage ${shutdownStage})`);
		return shutdownPromise;
	}
	shutdownReason = String(reason || "unknown");
	shutdownPromise = (async () => {
		const t0 = Date.now();
		console.log(`[shutdown] ${shutdownReason} received — draining (pid ${process.pid}, boot ${BOOT_ID})`);
		const watchdog = setTimeout(() => {
			console.error(`[shutdown] TIMEOUT after ${Date.now() - t0}ms at stage "${shutdownStage}" — exiting 1; use npm run stop -- --force if a child remains`);
			cleanupServerInfo();
			process.exit(1);
		}, SHUTDOWN_TIMEOUT_MS);
		try {
			shutdownStage = "listener close";
			try { httpServer.close(); } catch (err) { console.warn(`[shutdown] listener close: ${err?.message || err}`); }
			try { httpServer.closeAllConnections?.(); } catch (err) { console.warn(`[shutdown] connection close: ${err?.message || err}`); }
			console.log(`[shutdown] listener + connections closed (${Date.now() - t0}ms)`);

			shutdownStage = "terminal cleanup";
			let shells = -1;
			try { shells = terminalHub.closeAll(); }
			catch (err) { console.error("[shutdown] terminal kill failed:", err?.message || err); }
			console.log(`[shutdown] terminal shells killed: ${shells}`);

			shutdownStage = "agent flush";
			let hubSessions = -1;
			try { hubSessions = agentHub.shutdown(); }
			catch (err) { console.error("[shutdown] agent flush failed:", err?.message || err); }
			console.log(`[shutdown] agent runs aborted + sessions flushed (${hubSessions} in hub)`);

			shutdownStage = "store drain";
			const deadline = Date.now() + 5000;
			while (storePending.size > 0 && Date.now() < deadline) await sleepMs(25);
			console.log(`[shutdown] store drained (${storePending.size} ops pending, ${Date.now() - t0}ms)`);

			shutdownStage = "worker terminate";
			try { await sessionWorker.terminate(); }
			catch (err) { console.warn(`[shutdown] worker terminate: ${err?.message || err}`); }
			console.log(`[shutdown] session worker terminated (${Date.now() - t0}ms)`);

			shutdownStage = "PID cleanup";
			const removed = cleanupServerInfo();
			console.log(`[shutdown] PID record ${removed ? "removed" : "already absent/not owned"}`);
			clearTimeout(watchdog);
			console.log(`[shutdown] complete in ${Date.now() - t0}ms — bye`);
			process.exit(0);
		} catch (err) {
			clearTimeout(watchdog);
			console.error(`[shutdown] fatal during ${shutdownStage}: ${err?.stack || err?.message || err}`);
			cleanupServerInfo();
			process.exit(1);
		}
	})();
	return shutdownPromise;
}
process.on("exit", () => { cleanupServerInfo(); });
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGBREAK", () => void shutdown("SIGBREAK")); // Windows Ctrl+Break
if (process.env.PI_WEB_EXIT_ON_STDIN_CLOSE === "1") {
	// pipe-friendly graceful shutdown: when the parent's write end closes (shell
	// gone, npm killed, or the shutdown TEST on Windows where cross-process
	// signals cannot run handlers), drain exactly like Ctrl+C
	process.stdin.on("end", () => void shutdown("stdin end (parent closed the pipe)"));
	process.stdin.on("error", () => { /* EPIPE after exit — the end handler fires */ });
	process.stdin.resume();
}
