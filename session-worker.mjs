// session-worker.mjs — session store on a WORKER THREAD (JSONL format).
// Line 1 = metadata, subsequent lines = messages. Atomic writes via tmp+rename.
import { parentPort, workerData } from "node:worker_threads";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const SESSIONS_DIR = workerData.sessionsDir;
fs.mkdirSync(SESSIONS_DIR, { recursive: true });
// boot hygiene: stale .tmp leftovers from crashed writes must never be read as
// sessions (loadFromDisk filters by extension, but they'd still accumulate)
try { for (const f of fs.readdirSync(SESSIONS_DIR)) if (f.endsWith(".tmp")) { try { fs.unlinkSync(path.join(SESSIONS_DIR, f)); } catch { /* raced or locked — swept again next boot */ } } } catch { /* ignore */ }

import { SESSION_ID_RE } from "./session-id.mjs";
import { makeVersionsStore } from "./lib/versions-sidecar.mjs";
const sessionFile = (id) => path.join(SESSIONS_DIR, `${id}.jsonl`);
// VERSIONS sidecar (user design 2026-10-23): per-session delta records — the
// removed tail of every edit/rewrite, keyed by a monotonic vid + turn number +
// first message id, with simple meta. Restoring a version swaps the tail back
// (the replaced tail is captured first → lossless round trip).
const versionsFile = (id) => path.join(SESSIONS_DIR, `${id}.versions.jsonl`);

const cache = new Map(); // id -> { metadata, messages }
let loaded = false;
let loadPromise = null; // (neon review) ONE shared initial load — concurrent first ops must not race the scan

function validSessionMeta(metadata) {
	return !!metadata && typeof metadata === "object" && !Array.isArray(metadata) && typeof metadata.id === "string";
}

async function _loadFromDisk() {
	let files = [];
	try {
		// .versions.jsonl sidecars are NOT sessions — never load them into the cache
		files = fs.readdirSync(SESSIONS_DIR).filter((f) => (f.endsWith(".jsonl") || f.endsWith(".json")) && !f.endsWith(".versions.jsonl"));
	} catch { /* dir missing */ }
	for (const f of files) {
		try {
			const raw = await fsp.readFile(path.join(SESSIONS_DIR, f), "utf8");
			const nl = raw.indexOf("\n");
			const metadata = JSON.parse(nl === -1 ? raw : raw.slice(0, nl));
			// (neon review) the FILENAME is the write-time identity; a line-1 id that disagrees would
			// re-key the session after a restart (cache.get(sid) misses, listSessions lies, and a put
			// for the stem could clobber the id named in metadata). Skip mismatches — every op is
			// gated on SESSION_ID_RE, so this can only come from hand-edited files.
			const stem = f.replace(/\.(jsonl|json)$/, "");
			if (!validSessionMeta(metadata) || metadata.id !== stem) continue;
			const messages = nl === -1 ? [] : raw.slice(nl + 1).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
			cache.set(metadata.id, { metadata, messages });
		} catch { /* skip corrupt */ }
	}
	loaded = true;
}
function loadFromDisk() {
	if (loaded) return Promise.resolve();
	// (neon fix-diff review) loaded=true moves into the SUCCESS path: a FAILED scan leaves loaded
	// false so the next op retries it — locking in an empty cache after one bad scan would hide
	// every session until a restart. The rejection is logged and swallowed for the awaiting op
	// (it proceeds with whatever cache exists), same availability as before the fix.
	if (!loadPromise) loadPromise = _loadFromDisk().then(() => { loaded = true; }, (err) => console.error("[session-worker] initial load failed — the next op retries the scan:", err?.message || err)).finally(() => { loadPromise = null; });
	return loadPromise;
}

function listSessions() {
	const out = [];
	for (const j of cache.values()) out.push(j.metadata);
	// NaN-safe (neon review): missing/invalid lastModified must not poison the comparator
	const ts = (m) => { const t = Date.parse(m?.lastModified); return Number.isFinite(t) ? t : -1; };
	out.sort((a, b) => ts(b) - ts(a));
	return out;
}

// per-id put chains: the parentPort handler is ASYNC — with the server-side
// agent persisting every turn AND browsers pushing /ws/sync puts, two puts for
// the SAME session interleaved on the SHARED .jsonl.tmp path (one rename moved
// it away, the other's rename → ENOENT, observed 2026-10-21) and concurrent
// writes could corrupt each other. Serialize per id + unique tmp names.
const putChains = new Map();
// (neon review) ONE shared per-id queue for put AND delete AND versions-append: delOne used to
// bypass the chain (putChains.delete + unlink), so an in-flight _putOne's rename landed AFTER the
// unlink and RESURRECTED the deleted session (same for a versions append racing the sidecar
// unlink). Self-pruning like lib/versions-sidecar.mjs — drop the entry only while the chain is
// still ours, or the map grows for the process lifetime.
function enqueue(id, fn) {
	const prev = putChains.get(id) || Promise.resolve();
	const run = prev.then(fn);
	const tail = run.then(() => undefined, () => undefined);
	putChains.set(id, tail);
	void tail.then(() => { if (putChains.get(id) === tail) putChains.delete(id); });
	return run;
}
const putOne = (id, jsonl) => enqueue(id, () => _putOne(id, jsonl));
const delOne = (id) => enqueue(id, () => _delOne(id));
const versionsAppendChained = (id, record) => enqueue(id, () => versionsAppend(id, record));

async function _putOne(id, jsonl) {
	const lines = jsonl.split("\n").filter(Boolean);
	const metadata = JSON.parse(lines[0]);
	// (neon review) the payload's line-1 id MUST match the op id: a mismatch keys the cache under
	// `sid` but lists/restores as metadata.id — and after a worker restart loadFromDisk re-keys by
	// metadata.id, silently MOVING the session (or clobbering another one).
	if (!validSessionMeta(metadata) || metadata.id !== id) throw new Error(`put rejected: metadata.id (${String(metadata?.id).slice(0, 24)}) does not match the session id`);
	const messages = lines.slice(1).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
	const tmp = `${sessionFile(id)}.${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
	try {
		const fh = await fsp.open(tmp, "w");
		try { await fh.writeFile(jsonl, "utf8"); await fh.sync(); } finally { await fh.close(); }
		await fsp.rename(tmp, sessionFile(id));
	} catch (err) {
		try { await fsp.unlink(tmp); } catch { /* already gone */ }
		throw err;
	}
	// cache only after the disk write committed — a failed write must not leave memory ahead of disk
	cache.set(id, { metadata, messages });
}

async function _delOne(id) {
	cache.delete(id);
	try { await fsp.unlink(sessionFile(id)); } catch { /* gone */ }
	try { await fsp.unlink(versionsFile(id)); } catch { /* gone */ }
}

// --- versions sidecar (delta records with simple meta) -----------------------
// Extracted to lib/versions-sidecar.mjs (content-hash dedupe + sha — clickng
// "switch to" used to re-park byte-identical tails, user report 2026-10-24);
// same call signatures as before.
const versionsStore = makeVersionsStore(SESSIONS_DIR);
const versionsAppend = (id, record) => versionsStore.append(id, record);
const versionsList = (id) => versionsStore.list(id);
const versionsGet = (id, vid) => versionsStore.get(id, vid);

parentPort.on("message", async (msg) => {
	const { id, op } = msg || {};
	const payload = msg?.payload || {};
	const sid = String(payload.id || "");
	try {
		let result = null;
		if (op === "list") {
			await loadFromDisk();
			result = listSessions();
		} else if (op === "get" && SESSION_ID_RE.test(sid)) {
			await loadFromDisk();
			await putChains.get(sid); // (neon fix-diff review) read-your-writes: cache.set now lands AFTER the rename, so a read during an in-flight put must wait for it
			const entry = cache.get(sid);
			if (entry) {
				const lines = [JSON.stringify(entry.metadata)];
				for (const m of entry.messages || []) lines.push(JSON.stringify(m));
				result = { jsonl: lines.join("\n") + "\n", metadata: entry.metadata, messages: entry.messages };
			} else {
				result = null;
			}
		} else if (op === "meta" && SESSION_ID_RE.test(sid)) {
			// lightweight metadata probe (no 5MB message transfer) — the server's
			// non-regression guards for client session pushes: messageCount (stale
			// shrink guard) + firstIsSummary (compacted-mirror guard)
			await loadFromDisk();
			await putChains.get(sid); // (neon fix-diff review) the put-guards need the COMMITTED count, not the pre-put one
			const entry = cache.get(sid);
			result = entry ? { metadata: entry.metadata, messageCount: (entry.messages || []).length, firstIsSummary: !!(entry.messages || [])[0]?.isCompactionSummary } : null;
		} else if (op === "put" && SESSION_ID_RE.test(sid) && payload.jsonl) {
			await loadFromDisk(); // (neon review) the initial scan must not resurrect a just-deleted session
			await putOne(sid, payload.jsonl);
			result = true;
		} else if (op === "delete" && SESSION_ID_RE.test(sid)) {
			await loadFromDisk();
			await delOne(sid);
			result = true;
		} else if (op === "versions-append" && SESSION_ID_RE.test(sid)) {
			await loadFromDisk();
			result = await versionsAppendChained(sid, payload.record || {});
		} else if (op === "versions-list" && SESSION_ID_RE.test(sid)) {
			await putChains.get(sid); // (neon fix-diff review) a queued append is only visible through the shared chain
			result = await versionsList(sid);
		} else if (op === "versions-get" && SESSION_ID_RE.test(sid)) {
			await putChains.get(sid);
			result = await versionsGet(sid, payload.vid);
		} else {
			throw new Error("bad op: " + op);
		}
		parentPort.postMessage({ id, result });
	} catch (err) {
		parentPort.postMessage({ id, error: err?.message || String(err) });
	}
});
