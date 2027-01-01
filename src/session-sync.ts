// WebSocket session sync — shares sessions across devices via the local server.
//
// Protocol (JSON over /ws/sync):
//   client -> server: {type:"list"}                          -> {type:"sessions", sessions:[metadata]}
//                     {type:"get", id}                       -> {type:"session", id, data, metadata}
//                     {type:"put", id, data, metadata}       -> (broadcast) sessions list to others
//                     {type:"delete", id}
//
// Hardened (v3):
//   - broadcasts merge METADATA only, throttled AND coalesced (no overlapping
//     merge passes; one batched IndexedDB transaction instead of N)
//   - full session data pulled ONLY on explicit open (loadSession)
//   - push coalescing: rapid saves collapse into one in-flight put
//   - reconnect backoff WITH jitter; stale-socket generation guard
//   - waiter map cleaned up on both resolve and timeout
import { getAppStorage } from "./storage.js"; // P0: own storage layer (was pi-web-ui)

const TOMBSTONE_KEY = "sync-tombstones";
const TOMBSTONE_TTL = 30 * 24 * 3600 * 1000;
const META_MERGE_MIN_INTERVAL = 5000;

/** Runtime status of one session (hub-owned; idle = ABSENCE from the map). */
export interface RuntimeRecord {
	sessionId: string;
	status: "running" | "error";
	startedAt?: number;
	turn?: number;
	currentTool?: string | null;
	lastText?: string | null;
	pendingPrompts?: number;
	clients?: number;
	seq?: number;
	// auto-retry UI (2026-10-24): server-driven pending countdown / give-up note.
	// Presence is the signal — absent when nothing is pending.
	retry?: {
		state: "scheduled" | "given-up";
		attempt?: number;
		attempts?: number;
		retryAt?: number; // epoch ms (server clock) — clients tick locally
		delayMs?: number;
		epoch?: number;
		note?: string;
	};
}

type AnyRecord = Record<string, any>;

class SessionSync {
	private ws: WebSocket | null = null;
	private enabled = false;
	// runtime status map — VOLATILE by design (never persisted, never merged via
	// lastModified): applied OUTSIDE the 5s metadata throttle so status feels live
	private runtimeMap = new Map<string, RuntimeRecord>();
	private runtimeListeners = new Set<() => void>();
	private retry = 0;
	private retryTimer: any;
	private generation = 0; // invalidates callbacks from superseded sockets
	private pullInflight = new Map<string, Promise<AnyRecord | undefined>>();
	private pushInflight = new Map<string, Promise<void>>();
	private pushDirty = new Set<string>();
	private waiters = new Map<string, (msg: AnyRecord) => void>();
	private pendingPushes = new Set<string>(); // pushes queued while the socket is down (bugs.md #19)
	private pendingDeletes = new Set<string>(); // (C-01) deletes queued while the socket is down
	private merging = false;
	// (C-05) last-seen seq per session — outlives the active runtime record
	private runtimeSeq = new Map<string, number>();
	// (C-04) the latest metadata snapshot held while the throttle window is open
	private pendingMetaMerge: AnyRecord | null = null;
	private metaMergeTimer: any = null;
	private lastMetaMerge = 0;

	connect() {
		this.enabled = true;
		this.dial();
	}

	/** Runtime snapshot for UI badges (session list, header, resume banner). */
	runtimeSnapshot(): ReadonlyMap<string, RuntimeRecord> {
		return this.runtimeMap;
	}
	/** True while the sync socket is open — the runtime map is LIVE only then;
	 *  UIs built on runtimeSnapshot() show a "paused" note when this is false. */
	syncHealthy(): boolean {
		return this.ws?.readyState === WebSocket.OPEN;
	}
	/** Subscribe to runtime changes — fired immediately on every runtime frame
	 *  and on the full-replace inside "sessions" frames (bypasses the 5s throttle). */
	onRuntime(cb: () => void): () => void {
		this.runtimeListeners.add(cb);
		return () => this.runtimeListeners.delete(cb);
	}
	/** Seed from a REST /api/sessions snapshot (boot) — same seq guard as frames. */
	seedRuntime(sessions: AnyRecord[]) {
		for (const s of sessions || []) {
			if (s?.id && s.runtime) this.applyRuntime({ ...s.runtime, sessionId: s.id });
		}
	}
	private applyRuntime(rt: AnyRecord) {
		if (!rt?.sessionId) return;
		// (astra storage review C-05): the stale guard read the seq off the ACTIVE record —
		// idle DELETES that record, so an old running frame arriving after an idle re-created
		// a phantom "running" state. The watermark now survives the delete.
		const lastSeq = this.runtimeSeq.get(rt.sessionId);
		if (typeof rt.seq === "number" && lastSeq !== undefined && rt.seq <= lastSeq) return;
		if (typeof rt.seq === "number") this.runtimeSeq.set(rt.sessionId, rt.seq);
		if (!rt.status || rt.status === "idle") this.runtimeMap.delete(rt.sessionId);
		else this.runtimeMap.set(rt.sessionId, rt as RuntimeRecord);
		for (const cb of [...this.runtimeListeners]) {
			try { cb(); } catch { /* listener error */ }
		}
	}

	private dial() {
		if (!this.enabled) return;
		const gen = ++this.generation;
		try {
			const proto = location.protocol === "https:" ? "wss:" : "ws:";
			this.ws = new WebSocket(`${proto}//${location.host}/ws/sync`);
		} catch {
			this.scheduleRetry();
			return;
		}
		const sock = this.ws;
		this.ws.onopen = () => {
			if (gen !== this.generation) return;
			this.retry = 0;
			// de-sync mass reconnects after a server restart (jitter)
			setTimeout(() => {
				if (this.ws === sock && gen === this.generation) {
					this.send({ type: "list" });
					// flush puts queued while the socket was down (saves made during
					// reconnect windows used to be silently dropped — bugs.md #19)
					// (C-01) deletes flush FIRST, and a tombstoned id never re-pushes its body
					// (the server would resurrect a session the user deleted offline)
					// (neon S2) snapshot-then-clear: the old loop DELETED ids from pendingDeletes as
					// they were sent, so the pushes' tombstone check below never fired and a queued
					// push for a deleted session RESURRECTED it; and the unconditional clear() after
					// a mid-flush break dropped every still-queued push. Snapshots fix both: push()
					// self-requeues anything that fails to send (socket down by then).
					const deletesSnapshot = [...this.pendingDeletes];
					this.pendingDeletes.clear();
					for (const id of deletesSnapshot) {
						if (!this.send({ type: "delete", id })) { this.pendingDeletes.add(id); }
					}
					const pushesSnapshot = [...this.pendingPushes];
					this.pendingPushes.clear();
					for (const id of pushesSnapshot) {
						if (this.pendingDeletes.has(id)) continue; // tombstoned here — drop the stale body push
						this.push(id);
					}
				}
			}, Math.random() * 400);
		};
		this.ws.onmessage = (e) => {
			if (gen !== this.generation) return;
			if (typeof e.data === "string" && e.data.length > 50 * 1024 * 1024) return; // absurd size guard
			try {
				// (C-07) handle() is async — its rejections escaped the sync try/catch
				this.handle(JSON.parse(e.data)).catch((err) => console.warn("[sync] message handling failed:", err));
			} catch (err) {
				console.warn("[sync] bad message:", err);
			}
		};
		this.ws.onclose = () => {
			if (gen !== this.generation) return;
			this.ws = null;
			this.scheduleRetry();
		};
		this.ws.onerror = () => {
			try {
				sock.close();
			} catch {
				/* noop */
			}
		};
	}

	private scheduleRetry() {
		if (!this.enabled) return;
		const base = Math.min(30000, 1000 * 2 ** this.retry++);
		const delay = base * (0.5 + Math.random() * 0.5); // jitter
		clearTimeout(this.retryTimer);
		this.retryTimer = setTimeout(() => this.dial(), delay);
	}

	private send(msg: AnyRecord): boolean {
		if (this.ws?.readyState === WebSocket.OPEN) { this.ws.send(JSON.stringify(msg)); return true; }
		return false;
	}

	/** Mirror a locally-saved session to the server. Coalesces rapid saves. */
	push(id: string) {
		if (this.pushInflight.has(id)) {
			this.pushDirty.add(id);
			return;
		}
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
			// socket not up yet (boot-time load, reconnect window): queue instead of
			// silently dropping — previously send() no-op'd on a closed socket
			this.pendingPushes.add(id);
			return;
		}
		const p = this.pushNow(id)
			.catch((err) => console.warn("[sync] push failed:", err))
			.finally(() => {
				this.pushInflight.delete(id);
				if (this.pushDirty.delete(id)) this.push(id);
			});
		this.pushInflight.set(id, p);
	}

	private async pushNow(id: string) {
		const storage = getAppStorage();
		if (!storage.sessions) return;
		const data = await storage.sessions.get(id);
		const metadata = await storage.sessions.getMetadata(id);
		if (!data || !metadata) return;
		// (astra storage review C-01): push() checked OPEN before these two awaits — a socket
		// that closed since used to swallow the send silently (dropped from pushInflight, never
		// in pendingPushes). Re-queue for the reconnect flush instead.
		if (!this.send({ type: "put", id, data, metadata })) this.pendingPushes.add(id);
	}

	/** Fetch a full session from the server mirror (explicit, on open). */
	getSession(id: string): Promise<AnyRecord | undefined> {
		const existing = this.pullInflight.get(id);
		if (existing) return existing as Promise<AnyRecord | undefined>;
		const p = new Promise<AnyRecord | undefined>((resolve) => {
			const timer = setTimeout(() => {
				this.waiters.delete(id);
				this.pullInflight.delete(id);
				resolve(undefined);
			}, 6000);
			this.waiters.set(id, (msg: AnyRecord) => {
				clearTimeout(timer);
				this.waiters.delete(id);
				this.pullInflight.delete(id);
				resolve(msg.data ? { data: msg.data, metadata: msg.metadata } : undefined);
			});
			this.send({ type: "get", id });
		});
		this.pullInflight.set(id, p);
		return p;
	}

	/** Mirror a deletion to the server + tombstone locally (survives pulls). */
	async delete(id: string) {
		await this.tombstone(id);
		// (C-01) a delete with the socket down must reach the server after reconnect —
		// otherwise this device hides the session while every other device keeps it
		if (!this.send({ type: "delete", id })) this.pendingDeletes.add(id);
	}

	private async tombstone(id: string) {
		const storage = getAppStorage();
		const t = (await storage.settings.get<AnyRecord>(TOMBSTONE_KEY)) || {};
		t[id] = Date.now();
		await storage.settings.set(TOMBSTONE_KEY, t);
	}

	private async isTombstoned(id: string, lastModified?: string) {
		const storage = getAppStorage();
		const t = (await storage.settings.get<AnyRecord>(TOMBSTONE_KEY)) || {};
		const ts = t[id];
		if (!ts) return false;
		return !lastModified || new Date(lastModified).getTime() < ts;
	}

	private async handle(msg: AnyRecord) {
		if (msg.type === "runtime") {
			// runtime delta frame — applied IMMEDIATELY, bypassing the metadata throttle
			this.applyRuntime(msg.runtime);
			return;
		}
		if (msg.type === "session") {
			// only fulfill explicit getSession() requests — never auto-write
			const w = this.waiters.get(msg.id);
			if (w) {
				this.pullInflight.delete(msg.id);
				w(msg);
			}
			return;
		}
		if (msg.type === "put-rejected") {
			// server guard: this device pushed a stale copy (pre-compact or frozen);
			// the server mirror was kept. Surface it — the user should know their
			// local copy was not authoritative and the next restore resyncs.
			console.warn("[sync] put rejected by server:", msg.reason);
			try { window.dispatchEvent(new CustomEvent("pi-toast", { detail: `⚠ session sync rejected: ${String(msg.reason || "stale copy")}` })); } catch { /* noop */ }
			return;
		}
		if (msg.type !== "sessions") return;

		// runtime FULL-REPLACE from the embedded non-idle runtimes — before/independent
		// of the 5s metadata merge; clears stale state after reconnect/server restart
		if (Array.isArray(msg.sessions)) {
			const next = new Map<string, RuntimeRecord>();
			for (const m of msg.sessions) {
				if (!m?.id || !m.runtime || m.runtime.status === "idle") continue;
				next.set(m.id, { ...m.runtime, sessionId: m.id });
			}
			this.runtimeMap = next;
			// (C-05) the snapshot is server truth: re-seed watermarks from it and forget ids
			// it no longer lists (an old delta for a gone session must not resurrect anything)
			const fresh = new Set(next.keys());
			for (const [sid, rec] of this.runtimeSeq) if (!fresh.has(sid)) this.runtimeSeq.delete(sid);
			for (const [sid, rec] of next) if (typeof rec.seq === "number") this.runtimeSeq.set(sid, rec.seq);
			for (const cb of [...this.runtimeListeners]) {
				try { cb(); } catch { /* listener error */ }
			}
		}

		// (C-04) merge is extracted; the throttle above routes to it (directly or trailing)
		await this.mergeMeta(msg);
	}
	/** (C-04) extracted so the trailing throttle timer can merge the LATEST snapshot. */
	private async mergeMeta(msg: AnyRecord) {
		// throttle AND coalesce (no overlapping merge passes)
		const now = Date.now();
		if (now - this.lastMetaMerge < META_MERGE_MIN_INTERVAL || this.merging) {
			// (astra storage review C-04): a plain throttle DROPPED every snapshot inside the
			// window — if no later frame arrived, the newest metadata never landed. Keep the
			// latest and merge it when the window opens.
			this.pendingMetaMerge = msg;
			if (!this.metaMergeTimer) {
				// (neon S2) a 0ms floor: `merging` can still be true when the raw wait hits 0 — the
				// timer would fire, re-stash, and re-arm at 0ms in a tight loop until the merge ends
				const wait = Math.max(250, META_MERGE_MIN_INTERVAL - (now - this.lastMetaMerge));
				this.metaMergeTimer = setTimeout(() => {
					this.metaMergeTimer = null;
					const pending = this.pendingMetaMerge;
					this.pendingMetaMerge = null;
					if (pending) void this.mergeMeta(pending).catch((err) => console.warn("[sync] trailing merge failed:", err));
				}, wait);
				(this.metaMergeTimer as any).unref?.();
			}
			return;
		}
		this.lastMetaMerge = now;
		this.merging = true;
		try {
			const storage = getAppStorage();
			if (!storage.sessions) return;
			const toWrite: AnyRecord[] = [];
			for (const m of msg.sessions || []) {
				if (!m?.id) continue;
				if (await this.isTombstoned(m.id, m.lastModified)) continue;
				const local = (await storage.sessions.getMetadata(m.id)) as AnyRecord | null;
				if (!local || new Date(m.lastModified) > new Date(local.lastModified)) toWrite.push(m);
			}
			if (toWrite.length > 0) {
				// LocalStorageBackend writes are synchronous-fast — no batched IDB tx needed
				const backend = (storage.sessions as any).getBackend();
				for (const m of toWrite) await backend.set("sessions-metadata", m.id, m);
			}
		} finally {
			this.merging = false;
		}
	}

}

export const sessionSync = new SessionSync();
