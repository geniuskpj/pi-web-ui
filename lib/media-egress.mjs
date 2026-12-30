// lib/media-egress.mjs — SERVER-SIDE media: the image store, egress redaction, and the model-side
// hydration that produces base64 exactly once, at the provider call.
//
// THE MODEL (user design, 2026-10-25):
//   * the browser ENCODES the image (resize + webp/jpeg) — that is the only compression that happens;
//   * the server stores those bytes as **binary**, content-addressed by sha256. Never the raw
//     original, never base64 (base64 is 33% bigger and buys nothing);
//   * base64 is produced only when the LLM request is built (`hydrateImageData`), and it is transient;
//   * NO secondary compression: gz/br on an encoded image was MEASURED at ~0% — webp/jpeg/PNG are
//     already entropy-/deflate-coded (tests/image-compression.test.mjs keeps the numbers). The only
//     thing gz/br ever paid for was base64, i.e. exactly the inflation that storing binary removes.
//
// RETENTION (user decision: server by default, selectable per device):
//   `dir` set  → disk-backed (`<dir>/<hash[0..1]>/<hash>`): survives a restart, serves any device, and
//                is what lets a retry/fork/re-run still reach the bytes.
//   `persist: false` per image (or no `dir`) → memory only: the server can still feed the model while
//                it runs, and afterwards the client — which holds its own copy in IDB — re-uploads.
//
// The transcript keeps `{type:"image", mimeType, hash, bytes}` and the bytes stay in the store, so an
// attach/`/range`/history frame costs hashes instead of megabytes. Everything here is pure with
// respect to the SESSION FILE: inputs are never mutated, and a no-change case returns the ORIGINAL
// reference (so "no images" costs nothing and never invalidates a client cache).

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isMediaHash } from "./data-reduction.mjs";

/** sha256 of raw bytes, hex — the content address. */
export function hashOf(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

/** sha256 of a base64 payload without keeping the decoded copy around longer than needed. */
export function hashOfBase64(base64) {
	return hashOf(Buffer.from(String(base64 || ""), "base64"));
}

/**
 * The mime type of an encoded image, from its magic bytes. Needed because the store is
 * content-addressed by BYTES only: after a restart (or for a lookup with no transcript part at hand)
 * the Content-Type would otherwise be `application/octet-stream`, and a browser will not render that
 * as an <img>. Covers exactly the formats the composer can produce.
 */
export function sniffImageMime(bytes) {
	const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
	const at = (i) => (b.length > i ? b[i] : -1);
	if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return "image/png";
	if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "image/jpeg"; // 3 bytes is enough
	if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46) return "image/gif";
	if (at(0) === 0x42 && at(1) === 0x4d) return "image/bmp";
	if (b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
	// ISO-BMFF (ftyp): the BRAND decides — mp4/mov share the same box and must not be called an image
	// (grok review 2026-10-25: a blind `ftyp` match returned image/avif for everything BMFF).
	if (b.length >= 12 && b.toString("ascii", 4, 8) === "ftyp") {
		const brand = b.toString("ascii", 8, 12).toLowerCase();
		if (brand === "avif" || brand === "avis") return "image/avif";
		if (brand === "heic" || brand === "heix" || brand === "hevc" || brand === "hevx" || brand === "mif1" || brand === "msf1") return "image/heic";
		return "application/octet-stream";
	}
	return "application/octet-stream";
}

/**
 * The media store (see the file header for the two retention modes). Content-addressed, so putting
 * the same image twice is a no-op and two different mimeTypes over identical bytes dedupe to one blob.
 */
export function createMediaStore({ maxBytes = 64 * 1024 * 1024, dir = null } = {}) {
	const map = new Map(); // hash → { hash, bytes, mimeType, size, persisted }  (Map order = LRU order)
	let total = 0;

	const touch = (hash, entry) => { map.delete(hash); map.set(hash, entry); return entry; };
	/**
	 * Drop the least recently used entries, but only entries we can get BACK: a `persisted` blob is on
	 * disk, a memory-only one is gone for good (the browser retention mode). Evicting the only copy of
	 * an image that an in-flight model request still needs would silently strip it from the turn
	 * (grok review 2026-10-25, should-fix). Two passes: persisted first, memory-only only if that is
	 * not enough to get under the cap.
	 */
	const evict = () => {
		for (const pass of [true, false]) {
			for (const [hash, entry] of map) {
				if (total <= maxBytes) return;
				if (map.size <= 1) return;
				if (!!entry.persisted !== pass) continue;
				total -= entry.size;
				map.delete(hash);
			}
		}
	};
	const fileFor = (hash) => (dir ? path.join(dir, hash.slice(0, 2), hash) : null);
	// content-addressed writes race only with themselves (identical bytes), but a concurrent GET can
	// still read a TRUNCATED direct write — tmp + rename keeps every disk read all-or-nothing (neon review)
	const writeFileAtomic = (file, buf) => {
		const tmp = `${file}.${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
		try { fs.writeFileSync(tmp, buf); fs.renameSync(tmp, file); } catch (err) { try { fs.unlinkSync(tmp); } catch { /* gone */ } throw err; }
	};

	return {
		dir,
		/**
		 * Store (or re-find) the bytes under their hash. `persist: false` = memory only (the
		 * "browser keeps its images" retention mode, per image).
		 */
		put(hash, bytes, mimeType = null, { persist = true } = {}) {
			const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
			if (!buf.length) return null;
			// (neon review, relaxed to the M9 store contract) the hash must LOOK like one — 64 lowercase
			// hex, it becomes a file path — but the caller owns the key: agent-hub computes sha256(bytes),
			// tests use synthetic keys, and the HTTP route derives the hash server-side, so a content/key
			// mismatch never occurs over HTTP.
			if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
				const err = new Error("media hash must be 64 lowercase hex chars");
				err.status = 400;
				throw err;
			}
			// NO per-item size cap here (neon fix-diff review, REVERTED): maxBytes is the LRU CACHE
			// budget, not a validity bound — the old semantics let a single oversized blob occupy the
			// cache (evict stops at map.size <= 1) and image-compression.test.mjs D1 relies on a 1KB
			// store holding a 383KB image. Oversized uploads are bounded upstream (the HTTP route
			// caps at 12MB); a 413 here would break that contract with a 500-in-disguise.
			void maxBytes;
			// MIME POLICY (neon review + the M9 store contract, closes the stored-XSS chain): the HTTP
			// route accepts any image/* Content-Type — INCLUDING image/svg+xml, which renders as a
			// DOCUMENT when served same-origin (THE stored-XSS vector). The sniffed raster type wins;
			// unknown bytes keep the declared image/* mime UNLESS it is a renderable document type
			// (image/svg+xml) or not an image at all — those land as application/octet-stream, which the
			// GET route's nosniff turns into a forced download. The declared mime is never trusted for a
			// renderable document type.
			const sniffed = sniffImageMime(buf);
			const declared = typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
			const declaredRenderable = declared === "image/svg+xml" || declared === "image/svg" || !declared.startsWith("image/");
			const mime = sniffed !== "application/octet-stream" ? sniffed
				: declared && !declaredRenderable ? declared
				: "application/octet-stream";
			const existing = map.get(hash);
			if (existing) {
				// PROMOTION: an image first stored memory-only (browser retention) can be persisted later
				// (the user switched to server retention, or another device asked) — first writer must not
				// win forever (grok review 2026-10-25, should-fix).
				if (dir && persist && !existing.persisted) {
					try {
						fs.mkdirSync(path.dirname(fileFor(hash)), { recursive: true });
						writeFileAtomic(fileFor(hash), existing.bytes);
						existing.persisted = true;
					} catch { /* read-only dir: stay memory-only */ }
				}
				// heal legacy octet-stream entries from the POLICY mime, never from a raw caller mime
				if (existing.mimeType === "application/octet-stream") existing.mimeType = mime;
				return touch(hash, existing);
			}
			// `persisted` follows the DISK, not the intention (review 2026-10-31): it used to be computed
			// from `dir && persist` BEFORE the write, so a failed write (read-only dir, ENOSPC, EACCES)
			// left an entry claiming to be on disk — and `evict()` evicts persisted entries first
			// precisely because they can be re-read, so the image could vanish while `/media` 404s.
			let persisted = false;
			if (dir && persist) {
				try {
					fs.mkdirSync(path.dirname(fileFor(hash)), { recursive: true });
					writeFileAtomic(fileFor(hash), buf);
					persisted = true;
				} catch { /* a read-only data dir must not break a run: memory still serves it */ }
			}
			const entry = { hash, bytes: buf, mimeType: mime, size: buf.length, persisted };
			map.set(hash, entry);
			total += entry.size;
			evict();
			return entry;
		},
		/** The raw bytes: memory first, then disk (a disk hit warms the LRU without evicting). */
		get(hash) {
			const hit = map.get(hash);
			if (hit) return touch(hash, hit);
			if (!dir || !isMediaHash(hash)) return null;
			try {
				const bytes = fs.readFileSync(fileFor(hash));
				const entry = { hash, bytes, mimeType: sniffImageMime(bytes), size: bytes.length, persisted: true };
				map.set(hash, entry);
				total += entry.size;
				evict();
				return entry;
			} catch { return null; }
		},
		has(hash) { return map.has(hash) || !!(dir && isMediaHash(hash) && fs.existsSync(fileFor(hash))); },
		stats() { return { count: map.size, bytes: total, maxBytes, dir, onDisk: dir ? fs.existsSync(dir) : false }; },
		clear() { map.clear(); total = 0; },
	};
}

/**
 * Replace inline base64 with hash + size on an EGRESS copy of `messages`.
 *   messages: the transcript (never mutated)
 *   store:    a createMediaStore() instance (the caller owns it; the bytes end up there)
 * → { messages, media: [{hash, bytes, mimeType}], changed }
 * Identical images dedupe to one entry because the address IS the content, and a part that already
 * carries a valid hash is passed through untouched (double redaction cannot lose the bytes).
 */
export function redactImageData(messages, { store, persist = true } = {}) {
	if (!Array.isArray(messages)) return { messages, media: [], changed: false };
	const media = new Map(); // hash → { hash, bytes, mimeType }
	let changed = false;

	const out = messages.map((m) => {
		if (!Array.isArray(m?.content)) return m;
		let msgChanged = false;
		const content = m.content.map((part) => {
			if (part?.type !== "image") return part;
			if (isMediaHash(part.hash) && part.data === undefined) return part; // already redacted
			if (typeof part.data !== "string" || !part.data) return part;        // hash-only or empty
			const bytes = Buffer.from(part.data, "base64");
			if (!bytes.length) return part;
			const hash = hashOf(bytes);
			const mimeType = part.mimeType || "application/octet-stream";
			// the RETENTION of the connection that owns this egress must reach the store here too, or
			// "keep images in my browser" would still write them to the server's disk (grok 2026-10-25)
			try {
				store?.put(hash, bytes, mimeType, { persist });
			} catch (err) {
				// the store rejected the bytes (size cap): hash-only, no bytes stored. The part's declared
				// mime is INERT metadata here — serving is decided by the STORE entry (svg -> octet-stream)
				// plus the GET route's nosniff, so it round-trips harmlessly (M2d2/M3 contracts).
				console.warn(`[media-egress] store.put rejected — image travels hash-only: ${err?.message || err}`);
				msgChanged = true;
				return { type: "image", mimeType, hash, bytes: bytes.length };
			}
			if (!media.has(hash)) media.set(hash, { hash, bytes: bytes.length, mimeType });
			msgChanged = true;
			return { type: "image", mimeType, hash, bytes: bytes.length };
		});
		if (!msgChanged) return m;
		changed = true;
		return { ...m, content };
	});

	return { messages: changed ? out : messages, media: [...media.values()], changed };
}

/**
 * The MODEL path: restore `{ type:"image", data, mimeType }` from hashes. base64 exists only here.
 * lookup: a createMediaStore() instance, a Map, or a (hash) => { bytes, mimeType } | null function.
 * Redaction-only fields are dropped so hydrate(redact(x)) round-trips to the original ImageContent.
 * A MISS leaves the hash in place (never a half-image): callers that must not send a data-less image
 * part should check for it — see `missingImageHashes()`.
 */
export function hydrateImageData(messages, lookup) {
	if (!Array.isArray(messages)) return messages;
	const resolve = typeof lookup === "function" ? lookup
		: typeof lookup?.get === "function" ? (h) => lookup.get(h)
		: () => null;
	return messages.map((m) => {
		if (!Array.isArray(m?.content)) return m;
		let changed = false;
		const content = m.content.map((part) => {
			if (part?.type !== "image") return part;
			if (typeof part.data === "string" && part.data) {
				if (part.hash === undefined && part.bytes === undefined) return part;
				changed = true;
				const { hash, bytes, ...rest } = part; // drop redaction-only fields
				return rest;
			}
			if (!isMediaHash(part.hash)) return part;
			const hit = resolve(part.hash);
			if (!hit?.bytes) return part; // miss: leave the hash (the UI can still fetch it)
			changed = true;
			// the PART's mimeType wins: identical payloads dedupe to one entry, so the store's
			// mimeType is only the first writer's guess.
			return { type: "image", mimeType: part.mimeType || hit.mimeType || "application/octet-stream", data: Buffer.from(hit.bytes).toString("base64") };
		});
		return changed ? { ...m, content } : m;
	});
}

/** Image hashes still lacking bytes — the caller must warn instead of sending a broken part. */
export function missingImageHashes(messages) {
	const missing = [];
	for (const m of Array.isArray(messages) ? messages : []) {
		if (!Array.isArray(m?.content)) continue;
		for (const part of m.content) {
			// an EMPTY data string is as missing as no data at all
			if (part?.type === "image" && isMediaHash(part.hash) && !part.data) missing.push(part.hash);
		}
	}
	return missing;
}

/**
 * Age-based GC for the disk-backed media dir (review report.md M3, 2026-10-27): the in-memory LRU
 * bounded the process, but `data/media` grew with every session forever. Called at boot (and safe to
 * call again): blobs older than `days` are removed, the rest are left alone. Returns a summary so the
 * caller can log it. A home server keeping a year of screenshots is a storage leak, not a feature.
 */
export function purgeMediaOlderThan({ dir, days = 30, now = Date.now() } = {}) {
	if (!dir) return { removed: 0, kept: 0, bytes: 0 };
	// days <= 0 is the OFF switch (keep everything) — NOT "everything is older than now"
	if (!(Number(days) > 0)) {
		let kept = 0;
		for (const shard of safeReaddir(dir)) for (const file of safeReaddir(path.join(dir, shard))) { try { if (fs.statSync(path.join(dir, shard, file)).isFile()) kept++; } catch { /* gone */ } }
		return { removed: 0, kept, bytes: 0 };
	}
	const cutoff = now - Number(days) * 86400000;
	let removed = 0, kept = 0, bytes = 0;
	for (const shard of safeReaddir(dir)) {
		// (neon review) only OUR 2-hex shards — never rmdir/unlink a foreign name that found its way in
		if (!/^[a-f0-9]{2}$/.test(shard)) continue;
		const shardDir = path.join(dir, shard);
		for (const file of safeReaddir(shardDir)) {
			if (!/^[a-f0-9]{64}$/.test(file)) continue; // only our 64-hex blobs
			const full = path.join(shardDir, file);
			try {
				const st = fs.lstatSync(full); // (neon review) lstat: a SYMLINK pointing anywhere is skipped, never followed
				if (!st.isFile() || st.isSymbolicLink()) continue;
				if (st.mtimeMs < cutoff) { fs.unlinkSync(full); removed++; bytes += st.size; }
				else kept++;
			} catch { /* raced with another sweep */ }
		}
		// an emptied shard dir is noise: drop it
		try { if (fs.readdirSync(shardDir).length === 0) fs.rmdirSync(shardDir); } catch { /* not empty / gone */ }
	}
	return { removed, kept, bytes };
}

/** readdir that never throws (a missing dir is a valid state). */
function safeReaddir(dir) {
	try { return fs.readdirSync(dir); } catch { return []; }
}

/**
 * EGRESS INVARIANT GUARD (plan §6): every long base64 run still present in a payload.
 * Run it over an attach envelope / range body in tests (and optionally in dev on every egress
 * serialization): anything returned here is transfer that redaction missed.
 */
export function inlineBase64Runs(value, { minLength = 512 } = {}) {
	const found = [];
	const text = typeof value === "string" ? value : JSON.stringify(value ?? null) || "";
	const re = new RegExp(`[A-Za-z0-9+/]{${minLength},}={0,2}`, "g");
	let m;
	while ((m = re.exec(text))) found.push(m[0].length);
	return found;
}
