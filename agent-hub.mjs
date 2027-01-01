// agent-hub.mjs — SERVER-SIDE agent sessions (v2, hardened per Sonnet review).
//
// The agent loop (pi-agent-core) runs HERE in Node — never in the browser:
//   - LLM calls go directly to the provider (identical to the pi TUI path)
//   - API keys stay in .pi/auth.json on the server (never sent to clients)
//   - sessions persist to the worker store after every turn (atomic writes)
//   - every connected device (laptop/phone) is a viewer/controller via /ws/agent
// Clients can disconnect at any time — long jobs keep running server-side.
import { Agent } from "@earendil-works/pi-agent-core";
import { alignDown } from "./lib/chunk-window.mjs";
import { isMediaHash } from "./lib/data-reduction.mjs";
// egress redaction (plan §2.2b): inline base64 → content hash + the /media route
import { createMediaStore, redactImageData, hydrateImageData, missingImageHashes } from "./lib/media-egress.mjs";
// PEERS (plan-subagents.md): a delegation is a NORMAL session with a role, and a supervisor owns the
// lifecycle/caps/abort-tree so no hub lock is ever held across a child's run (grok review P0-3).
import { createPeerSupervisor } from "./peer-supervisor.mjs";
import { composeRolePrompt, PEER_LIMITS } from "./lib/peer-roles.mjs";
// ARENA AS A BACKEND (2026-10-31): a peer whose model is `arena/<slug>` runs through the SAME session,
// role, tools, journal, status and control code — only its streamFn and model object differ.
import { parseModelSpec, arenaModel, makeArenaStreamFn } from "./lib/arena-stream.mjs";
import { peerStarted, peerEnded, appendJournal, danglingSpawns, peerView, buildPeerResult, resultText, PEER_RESULT_FIELDS } from "./lib/peer-lifecycle.mjs";
// pi-ai 1.4.0: AgentOptions.streamFn is REQUIRED — the compat subpath exports the
// generic streamSimple dispatcher (routes on model.api) and auto-registers the
// builtin api providers on import
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { streamGoogle } from "./lib/google-generative.mjs";
import { AUTO_RETRY_DEFAULTS, retryWaitMs } from "./lib/retry-policy.mjs";
import { clampThinkingLevelForModel } from "./lib/thinking-levels.mjs";
import { SESSION_ID_RE } from "./session-id.mjs";
import crypto from "node:crypto";

const HOT_AGENT_CAP = 10;
const IDLE_EVICT_MS = 30 * 60 * 1000;

// Google tool turns need native thought_signature round-tripping (see
// lib/google-generative.mjs); other providers keep the normal dispatcher.
// Per-CALL dispatch (not frozen at Agent construction): setModel() swaps
// entry.agent.state.model in place, so a session created before a switch to
// Gemini would otherwise keep streamSimple and hit "Function call is missing
// a thought_signature" 400s on tool turns. Agent passes the live state.model
// into the streamFn on every call, so this tracks mid-session model switches.
const routeStreamFn = (model, context, options) =>
	(model?.provider === "google" ? streamGoogle : streamSimple)(model, context, options);

function extractPreviewText(content, maxLen = 120) {
	if (typeof content === "string") return content.trim().replace(/\s+/g, " ").slice(0, maxLen);
	if (Array.isArray(content)) {
		const tb = content.find((b) => b.type === "text" && b.text);
		if (tb) return tb.text.trim().replace(/\s+/g, " ").slice(0, maxLen);
	}
	return "";
}

/** The WHOLE text of a message content (no truncation) — a peer's report is its product. */
function fullTextOf(content) {
	if (typeof content === "string") return content.trim();
	if (Array.isArray(content)) return content.filter((b) => b?.type === "text" && b.text).map((b) => b.text).join("\n\n").trim();
	return "";
}

/** Repair toolResult identity that the OLD mirror format dropped (pre-2026-10-22
 *  _writeSession wrote only {role, content, timestamp}, losing the top-level
 *  toolCallId/toolName). After a restart the hub hydrated such mirrors and the
 *  openai-completions converter emitted role:"tool" messages WITHOUT
 *  tool_call_id (and duplicated them) → provider 400 (nvidia NIM:
 *  "missing field tool_call_id"), permanently, because the failed run appended
 *  an empty assistant message that every retry kept in the history.
 *
 *  Re-links each orphan toolResult to an unclaimed toolCall of the preceding
 *  assistant (call order, skipping ids already claimed by linked results in the
 *  same group — commit-review P2: a linked "a" + orphan group with calls [a,b]
 *  must yield b, never a duplicate), backfills toolName, and strips toolCalls
 *  that still got no result (openai-completions also 400s on tool_calls without
 *  a following tool message). Idempotent: already-linked messages pass through
 *  untouched. Optional `stats` object collects exact repair counts:
 *  { relinked, dropped, danglingStripped } (commit-review P3 — dropped orphans
 *  must not be reported as re-linked). */
export function normalizeRestoredMessages(messages, stats) {
	if (!Array.isArray(messages)) return messages;
	const out = messages.map((m) => (Array.isArray(m?.content) ? { ...m, content: [...m.content] } : { ...m }));
	let changed = false;
	for (let i = 0; i < out.length; i++) {
		const m = out[i];
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		const calls = m.content.filter((b) => b?.type === "toolCall");
		if (!calls.length) continue;
		// bounds of the consecutive toolResult group that follows this assistant
		let end = i + 1;
		while (end < out.length && out[end].role === "toolResult") end++;
		// pass 1 — ids already claimed by linked results in this group are trusted
		const claimed = new Set();
		for (let t = i + 1; t < end; t++) if (out[t].toolCallId) claimed.add(out[t].toolCallId);
		// pass 2 — each orphan gets the first UNCLAIMED call id (call order)
		for (let t = i + 1; t < end; t++) {
			if (out[t].toolCallId) continue;
			let c = 0;
			while (c < calls.length && claimed.has(calls[c].id)) c++;
			if (c < calls.length) {
				out[t] = { ...out[t], toolCallId: calls[c].id, toolName: out[t].toolName ?? calls[c].name };
				claimed.add(calls[c].id);
				changed = true;
				if (stats) stats.relinked++;
			}
		}
		// pass 3 — drop assistant toolCalls with no result in the group (dangling
		// tool_call is ALSO a provider 400)
		if (calls.some((c) => !claimed.has(c.id))) {
			const dangling = calls.filter((c) => !claimed.has(c.id)).length;
			const kept = m.content.filter((b) => b?.type !== "toolCall" || claimed.has(b.id));
			if (kept.length === 0) kept.push({ type: "text", text: "(tool call interrupted by error)" });
			out[i] = { ...m, content: kept };
			changed = true;
			if (stats) stats.danglingStripped += dangling;
		}
	}
	// toolResults that still have no id (not directly after their assistant) cannot
	// be converted — role:"tool" without tool_call_id is a provider 400. Drop them;
	// losing one orphan tool output beats a permanently dead session.
	const orphansBefore = out.filter((m) => m.role === "toolResult" && !m.toolCallId).length;
	const linked = out.filter((m) => !(m.role === "toolResult" && !m.toolCallId));
	if (linked.length !== out.length) {
		changed = true;
		if (stats) stats.dropped += orphansBefore;
	}
	return changed ? linked : messages;
}

// ---- compaction (pi /compact parity) ---------------------------------------
// Serialization: [User]/[Assistant]/[Assistant tool calls]/[Tool result (name)]
// plain text so the model treats it as MATERIAL to summarize, not a conversation
// to continue. Thinking blocks are OMITTED (pi: replayed thinking is often not
// in the live context — including it could make the request bigger than what it
// summarizes). Tool results truncated to 2000 chars with a marker (they are the
// biggest context contributors).
const serializeConversation = (messages) => {
	const textOf = (content) => (typeof content === "string" ? content : (Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text || "").join("\n") : ""));
	const out = [];
	for (const m of messages) {
		if (m.role === "user") out.push("[User]: " + textOf(m.content));
		else if (m.role === "assistant") {
			const t = textOf(m.content).trim();
			if (t) out.push("[Assistant]: " + t);
			const calls = (Array.isArray(m.content) ? m.content : []).filter((b) => b?.type === "toolCall").map((b) => `${b.name}(${JSON.stringify(b.arguments || {})})`).join("; ");
			if (calls) out.push("[Assistant tool calls]: " + calls);
		} else if (m.role === "toolResult") {
			let t = textOf(m.content);
			if (t.length > 2000) t = t.slice(0, 2000) + `\n[… ${t.length - 2000} chars truncated]`;
			out.push(`[Tool result${m.toolName ? " (" + m.toolName + ")" : ""}]: ` + t);
		}
	}
	return out.join("\n\n");
};

export class AgentHub {
	constructor({ modelsStore, getAuth, persist, broadcast, getTools, getSystemPrompt, defaultModelId, onRuntimeChange, loadMessages, summarize, backupMirror, versions, mediaDir, getRoles, peerLimits, arena, llmConcurrency, workspaceDir = null, peerToolsTemplate = null, getThinkingBudgets = null }) {
		this.modelsStore = modelsStore;
		this.getAuth = getAuth;
		// (thinking-budget fix 2026-12-31) pi settings.json `thinkingBudgets` — the GLOBAL per-level
		// token budgets for token-budget providers (openai-completions thinking_token_budget /
		// chat-template thinking.budget $var). NEVER passed before: pi-ai fell back to its built-in
		// DEFAULT_THINKING_BUDGETS, and for models WITHOUT a budget field in compat the request
		// carried NO cap at all — an uncapped reasoning phase shares max_tokens with the answer and
		// can consume the WHOLE response (finish_reason=length mid-thought) = the "thinking stopped
		// without any notice" report. Per-model samplingParamsByThinkingLevel (models.json)
		// overrides this per level; this accessor is the global fallback layer.
		this.getThinkingBudgets = typeof getThinkingBudgets === "function" ? getThinkingBudgets : null;
		this.persist = persist; // async (id, data, metadata) — worker store (atomic)
		// optional store READ accessor (server.mjs wires storeOp("get")): lets
		// forkSession self-hydrate a cold session (hub restart, no attach yet)
		this.loadMessages = loadMessages || null; // async (id) → {messages, metadata} | null
		this.summarize = summarize || null; // async ({model, serialized, previousSummary, signal}) → summary text
		this.backupMirror = backupMirror || null; // async (id) → backup path | null (pre-compact safety copy)
		// VERSIONS (user design 2026-10-23): delta sidecar ops — {append(id, record),
		// list(id), get(id, vid)}; every ✎ edit parks the removed tail here with
		// simple meta (vid/turn/firstId/count) so versions are restorable
		this.versions = versions || null;
		this.broadcast = broadcast; // (sessionId, msg) — send to attached clients
		// MEDIA STORE (user design 2026-10-25): the image is kept as BINARY — never base64, never the raw
		// original (the browser already resized/encoded it). base64 is produced only when the LLM request
		// is built (`hydrateImageData`). `dir` makes it survive a restart, which is what "keep the session
		// image on the server" means; the in-memory LRU in front of it is just a read cache.
		this.media = createMediaStore({
			maxBytes: Math.max(8, Number(process.env.PI_WEB_MEDIA_CACHE_MB) || 64) * 1024 * 1024,
			dir: mediaDir || null,
		});
		this._redactedMsg = new WeakMap(); // message object → its redacted twin (once per object)
		// RETENTION (Settings → Data use → Image storage). PER SESSION, per attached requester
		// (external review I3, 2026-10-28): this used to be ONE process-wide boolean assigned from a
		// per-connection frame, so the last device to attach decided for every session on the server.
		//   mediaRetention : sessionId → Map<requesterId, "server" | "browser">   (attached devices)
		//   entry.retention: the last explicit choice for that session — STICKY, so a phone that said
		//                    "browser" keeps that session off the disk after it disconnects
		// Effective value: "browser" if ANY attached requester asked for it, else the sticky choice,
		// else the default (".mediaDefaultPersist").
		this.mediaDefaultPersist = true;   // "server" (default) = persist to disk
		this.mediaRetention = new Map();   // sessionId → Map<requesterId, mode>
		// server-side toolset (2026-10-21): the SAME builtin+extension tools the exec
		// bridge exposes — executed IN THIS PROCESS by the server-side agent loop, so
		// a run survives browser closes and every device sees live progress
		// getTools(sessionId, meta) — the SERVER decides the tool list per session: a peer gets its role's
		// narrowed set (never `subagent`), a user session gets the bound `subagent` tool.
		this.getTools = getTools || (() => []);
		this.getRoles = getRoles || (() => null);   // (name) → role | null, from .pi/agents/*.md + builtins
		this.workspaceDir = workspaceDir || null;   // the peer tool block's Workspace anchor (path-scoped tools)
		this.peerToolsTemplate = peerToolsTemplate || null; // () => the USER-EDITABLE peer tool prompt (server.mjs resolves env/file; mtime-hot-reloaded)
		this.peerLimits = { ...PEER_LIMITS, ...(peerLimits || {}) };
		// the arena bridge (optional, injected): `{ available(), chat() }` — see lib/arena-stream.mjs
		this.arena = arena || null;
		// PEER SUPERVISOR: owns child promises, the abort tree, the caps and a heartbeat. The hub only
		// gives it `run` (create the child session + prompt it) and a journal accessor (metadata.peers).
		this.peers = createPeerSupervisor({
			run: (peer, hooks) => this._runPeer(peer, hooks),
			journal: (sessionId) => this.sessions.get(sessionId)?.peerJournal || [],
			onEvent: (parentId, peer) => this._emitPeer(parentId, peer),
			limits: this.peerLimits,
		});
		// effective system prompt (WEB_SYSTEM.md > trusted project SYSTEM.md > global
		// SYSTEM.md, APPEND_SYSTEM.md appends) — same precedence the browser path uses
		this.getSystemPrompt = getSystemPrompt || (() => undefined);
		this.defaultModelId = String(defaultModelId || ""); // pi settings.json default
		this.onRuntimeChange = onRuntimeChange || null; // (sessionId, runtime) → server pushes the runtime delta frame
		this.sessions = new Map(); // sessionId -> entry
		this.subscribers = new Map(); // sessionId -> Set<SSE callbacks> — stable fan-out, NEVER a broadcast swap
		this.discarded = new Set(); // deleted session ids — persist skips them (no resurrection)
		// AUTO-RETRY DEFAULT (2026-12-06): enabled with the default schedule from boot, NOT only
		// after a WS client attaches and pushes set-auto-retry. REST prompts
		// (POST /api/agent/prompt) and peer child sessions have no UI attach of their own, and
		// `this.autoRetry` used to stay undefined — which the scheduler reads as DISABLED — so
		// their 503s never retried. The client still pushes its preference on every attach and
		// overrides this.
		this.autoRetry = { enabled: true, ...AUTO_RETRY_DEFAULTS };
		// GLOBAL in-flight LLM cap (arena guidance 2026-12-06 on NVIDIA `queue max_wait_ms`
		// 503s): concurrent sessions retrying in lockstep keep the router queue pegged at its
		// 15s admission cap. Per-session runs are already serialized by promptLock; this
		// semaphore bounds ACROSS sessions/peers. Default 2; <=0 = unlimited.
		this.llmConcurrency = Math.max(0, Math.floor(Number(llmConcurrency ?? process.env.PI_WEB_LLM_CONCURRENCY ?? 2) || 0));
		this._llmInFlight = 0;
		this._llmWaiters = [];
	}

	/** Run one LLM call under the global in-flight cap. */
	async _withLlmSlot(fn) {
		if (this.llmConcurrency <= 0) return fn();
		while (this._llmInFlight >= this.llmConcurrency) await new Promise((r) => this._llmWaiters.push(r));
		this._llmInFlight++;
		try { return await fn(); }
		finally { this._llmInFlight--; this._llmWaiters.shift()?.(); }
	}

	// Resolve a model id to a concrete model object. The SAME id can exist under several
	// providers (pi's models-store cache is one source of collisions, e.g. gemini ids under
	// github-copilot). Resolution order: explicit preferredProvider → the provider that
	// actually has a credential (usable) → first hit. Without the usable check, picking a
	// gemini model after adding a google key resolved to github-copilot and the run died
	// with "No API key for provider: github-copilot" (2026-12-06).
	_getModel(modelId, preferredProvider) {
		const hits = [];
		for (const p of Object.values(this.modelsStore)) {
			const m = (p.models || []).find((x) => x.id === modelId);
			if (m) hits.push({ model: { ...m, provider: p.name || m.provider }, usable: !!p.apiKey });
		}
		if (!hits.length) return undefined;
		const preferred = preferredProvider ? hits.find((h) => h.model.provider === preferredProvider) : null;
		const chosen = preferred || hits.find((h) => h.usable) || hits[0];
		return chosen.model;
	}

	_defaultModel() {
		if (this.defaultModelId) {
			const hit = this._getModel(this.defaultModelId);
			if (hit) return hit;
		}
		for (const p of Object.values(this.modelsStore)) {
			const m = (p.models || [])[0];
			if (m && p.apiKey) return { ...m, provider: p.name || m.provider };
		}
		for (const p of Object.values(this.modelsStore)) {
			const m = (p.models || [])[0];
			if (m) return { ...m, provider: p.name || m.provider };
		}
		return undefined;
	}

	getSession(sessionId, { modelId, model: modelObject = null, streamFn = null, thinkingLevel, title, messages, rewriteSeq, rewrittenFrom, role = null, parentSession = null } = {}) {
		// (neon part_00 S-01) EVERY external id funnels through here or attach — gate BEFORE
		// discarded.delete() so a crafted id can never reach the store/backup boundaries.
		if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
			throw new Error(`invalid session id "${String(sessionId).slice(0, 24)}"`);
		}
		this.discarded.delete(sessionId); // explicit re-open undeletes
		let entry = this.sessions.get(sessionId);
		if (!entry) {
			// an explicit model object (arena) wins over the catalog lookup; streamFn too
			const model = modelObject || this._getModel(modelId) || this._defaultModel();
			if (!model) throw new Error("no models available");
			// Google tool turns need native thought_signature round-tripping (see
			// lib/google-generative.mjs); other providers keep the normal dispatcher.
			const effectiveStreamFn = streamFn || routeStreamFn;
			// remembered so a force-kill rebuild keeps the same backend (arena peers are the case that matters)
			const rememberStreamFn = effectiveStreamFn;
			// a PEER starts from its role's system prompt and its role's tool set — the two things that
			// make it a peer rather than a second chat
			const requestedLevel = thinkingLevel || role?.thinking || "high";
			const level = clampThinkingLevelForModel(model, requestedLevel);
			// (2026-12-2x) a models.json thinkingLevelMap can HIDE the requested level — a silent
			// downgrade to a lower/off level reads exactly like "thinking stopped unexpectedly".
			// Surface it; the map is data-driven (provider rules), not our choice.
			if (level !== requestedLevel) {
				console.log(`[hub] ${sessionId.slice(0, 8)}: thinking "${requestedLevel}" is not offered by ${model?.id || "the model"} — clamped to "${level}" (thinkingLevelMap)`);
			}
			const isPeer = !!role;
			// the server resolves this (lib/system-prompt.mjs): a prompt FILE when one is
			// configured, otherwise a built-in prompt composed in code — so this is never
			// undefined in practice, and the `systemPrompt ? … : …` belt-and-braces stays
			// for embedders that pass no resolver at all.
			// the system prompt's <tools> section must list EXACTLY the tools this session gets
			// (user decision 2026-12-22): compute the per-session list once and share it — a peer's
			// prompt never names `subagent`, a PI_WEB_TOOLS-filtered deploy never names filtered
			// tools. Objects ({name, description}) so the section renders the previous bullet format.
			const sessionTools = this.getTools(sessionId, { role, kind: isPeer ? "peer" : "user", depth: isPeer ? 1 : 0, parentSession });
			const basePrompt = this.getSystemPrompt(sessionTools.map((t) => ({ name: t.name, description: t.description })));
			// (2026-12-2x) replace-mode peers used to lose the parent prompt WHOLESALE — including the
			// <tools> inventory — so a peer never learned which tools it had and could not use them.
			// composeRolePrompt now appends the MINIMAL tool block (exact names, ≤12-word purposes,
			// workspace root) from the ACTUAL narrowed set, in both modes.
			const systemPrompt = isPeer
				? composeRolePrompt(role, {
						parentPrompt: basePrompt,
						tools: sessionTools,
						cwd: this.workspaceDir,
						template: this.peerToolsTemplate ? this.peerToolsTemplate() : null,
					})
				: basePrompt;
			const thinkingBudgets = this.getThinkingBudgets?.(); // (neon S4) evaluate ONCE — omit the key when null
			const agent = new Agent({
				streamFn: effectiveStreamFn, // pi-ai 1.4.0 requires it; arena passes its own
				...(thinkingBudgets ? { thinkingBudgets } : {}),
				initialState: {
					model,
					thinkingLevel: level,
					// re-link toolResults that lost toolCallId in an old mirror (2026-10-22:
					// nvidia NIM 400s on tool messages without tool_call_id after restart)
					// a session file holds hash-only image parts (see _writeSession) → back to bytes for the model
					messages: messages ? normalizeRestoredMessages(hydrateImageData(messages, this.media)) : [],
					...(systemPrompt ? { systemPrompt } : {}),
					// the SERVER narrows this per session: a peer gets its role's tools, never `subagent`
					tools: sessionTools,
				},
			});
			agent.getApiKey = (provider) => this._apiKeyFor(provider);
			entry = {
				agent,
				// HYDRATION FLAG (2026-10-24): an entry created BEFORE the transcript is
				// loaded must not look hydrated — a fresh entry legitimately carries one
				// message (the materialized system prompt), so "messages.length > 0" is
				// NOT a usable proxy. The caller-supplied `messages` argument is the
				// authoritative signal: when it is present the caller HAS the transcript.
				hydrated: messages !== undefined,
				model,
				thinkingLevel: level,
				seq: 0, // monotonic event sequence for attach dedup
				pending: new Map(), // attached-socket event buffer (subscribe-first attach)
				buffer: null, // attach() buffering hook — non-null ⇒ emit path queues events
				promptLock: null, // per-session prompt mutex (two devices racing an idle prompt)
				runtime: { status: "idle", startedAt: null, turn: 0, currentTool: null, lastText: null, pendingPrompts: 0 },
				previewTimer: null, // 2s trailing timer for the lastText preview (bounded chatter)
				lastActivity: Date.now(),
				persistTimer: null,
				persistMaxTimer: null,
				userPersisted: false,
				followUpCount: 0,
				mutateEpoch: 0, // bumped by rewriteSession — invalidates prompts queued pre-truncate
				// TAIL-FIRST CACHE (2026-10-24): persisted rewrite generation + the seq
				// where the last rewrite started. seqs < rewrittenFrom are identity-stable
				// across epochs (this product never rewrites a prefix in place), so client
				// IDB chunks strictly below rewrittenFrom survive edits/restores/retries.
				// MAX_SAFE_INTEGER = no rewrite yet ("everything stable") — Math.min-safe.
				rewriteSeq: rewriteSeq || 0,
				rewrittenFrom: rewrittenFrom ?? Number.MAX_SAFE_INTEGER,
				pendingPrompt: null, // steering UI payload {text, images, queuedAt} while held
				pendingPromptMessage: null, // the exact AgentMessage — consumed on message_end
			};
			// peer identity (D1/D10): `kind` is the wire field the session list + /ws/sync use to keep
			// subagent sessions out of the normal list, `parentSession` links back for the peer panel
			entry.streamFn = rememberStreamFn; // the backend this session runs on (see _forceKill)
			entry.kind = isPeer ? "peer" : "user";
			entry.parentSession = parentSession || null;
			entry.peerRole = role?.name || null;
			entry.peerJournal = [];         // this session's OWNS children (parents only)
			// a peer inherits the PARENT's retention (grok pre-restart review: this line used to be a no-op,
			// so a child of a "browser" session would persist its own images under the process default)
			if (role && parentSession && this.sessions.has(parentSession)) {
				// (neon part_00 S-02) inherit the parent's EFFECTIVE retention (votes + sticky), not the
				// sticky field alone — a browser-vote parent must not spawn a peer that persists to disk
				entry.retention = this.mediaPersistFor(parentSession) ? "server" : "browser";
			}
			if (title) entry.title = title; // sticky-title source (mirror metadata)
			this.sessions.set(sessionId, entry);

			// the unsubscribe is KEPT so a wedged run can be detached (see _forceKill)
			entry.unsub = this._bindAgent(entry, sessionId);
		}
		entry.lastActivity = Date.now();
		return entry;
	}

	/** Subscribe-first attach: buffer events while building the snapshot, then
	 *  deliver snapshot + buffered (deduped by seq). Prevents event loss.
	 *  2026-10-21: per-session entry.buffer hook — the old implementation swapped
	 *  the GLOBAL this.broadcast, which was not reentrant when two attaches
	 *  interleaved (one restore clobbered the other's interception). */
	async attach(sessionId, deliver, { tailFirst = false, haveTo = 0 } = {}) {
		// HYDRATE FIRST (2026-10-24): the attach used to build its snapshot from
		// whatever entry existed — so a session whose entry was created before the
		// transcript loaded (a raced store read, a prompt, an earlier attach) shipped
		// an empty window for the life of the process. Awaiting the load here makes
		// the snapshot correct no matter which path created the entry.
		await this._ensureEntry(sessionId);
		const entry = this.getSession(sessionId);
		const queue = (entry.buffer = []); // emit path buffers while non-null
		const state = {
			exists: true,
			title: this._sessionTitle(sessionId),
			messages: entry.agent.state.messages,
			model: entry.agent.state.model,
			thinkingLevel: entry.agent.state.thinkingLevel,
			isStreaming: entry.agent.state.isStreaming,
			seq: entry.seq,
			pendingPrompt: entry.pendingPrompt ?? null,
		};
		// TAIL-FIRST ATTACH (2026-10-24): a capable client (tailFirst) gets the last
		// ~512KB of serialized messages instead of the whole 2-7.3MB transcript; the
		// sparse envelope tells it where the window sits (index = seq) so it can
		// backfill older messages via /range into IDB. Small sessions: full attach.
		if (tailFirst) {
			const msgs = entry.agent.state.messages;
			const count = msgs.length;
			let bytes = 0, from = count;
			while (from > 0 && (bytes < 1024 * 1024 || from === count)) { // TAIL_BYTES = 1MB (user: 512KB felt too short)
				from--;
				try { bytes += JSON.stringify(msgs[from]).length; } catch { bytes += 256; }
			}
			// C4: snap the window start to a chunk boundary (the same helper /range uses) so a
			// live-written chunk and this window share a key — but never snap all the way to 0,
			// which would turn a huge-message tail into a full attach (the byte-derived start
			// stays in that edge case, leaving at most one partial chunk at the seam).
			const snapped = alignDown(from);
			if (snapped > 0) from = snapped;
			if (from > 0 && bytes > 768 * 1024) { // only worth it when the tail is meaningfully smaller
				// C4 "don't re-send what the client has": haveTo is the end of the client's cached
				// coverage. The claim snaps DOWN, so the wire may carry up to 63 messages the
				// client already has (harmless — mergeRanges replaces them) rather than forcing
				// it to fetch a partial chunk. A claim below the window start sends everything.
				const claim = Math.max(0, Math.min(Number(haveTo) || 0, count));
				// A claim that REACHES the session end means the client holds the whole window,
				// including the trailing partial chunk — send nothing at all (the ideal return
				// visit: zero bytes). Anything less snaps down (see above).
				const sentFrom = claim >= count ? count : Math.max(from, alignDown(claim));
				state.messages = msgs.slice(sentFrom);
				state.sparse = { fromSeq: from, messageCount: count, sentFrom, rewriteSeq: entry.rewriteSeq || 0, rewrittenFrom: entry.rewrittenFrom || 0 };
			}
		}
		entry.buffer = null; // stop buffering BEFORE delivering (synchronous — no interleave)
		// EVERY frame this attach hands over is redacted (2026-10-31, pre-restart review): the snapshot was
		// built from `entry.agent.state.messages` RAW and `deliver` sent it verbatim, so every device got
		// the inline image base64 back on attach (and wrote it into its IDB cache) — the REST/range paths
		// redacted, this one did not. `deliver` is the single choke point: the snapshot, the peer frame and
		// the frames buffered while the snapshot was being built all pass through it.
		const send = (msg) => deliver(this.redactFrame(msg));
		send({ type: "state", sessionId, ...state, rewriteSeq: entry.rewriteSeq || 0, rewrittenFrom: entry.rewrittenFrom || 0 });
		// PEERS SNAPSHOT (M2): one frame with every child + its truth status; deltas follow as `peer`
		try {
			const peers = this.peersOf(sessionId);
			if (peers.length) send({ type: "peers", sessionId, peers, budget: this.remainingPeerBudget(sessionId) });
		} catch { /* a peer failure must never break an attach */ }
		for (const msg of queue) send(msg);
		return entry;
	}

	/**
	 * BOOT RECONCILE (C18, grok P0-2): a spawn the server died on leaves a dangling `subagent` tool call
	 * in the parent's transcript and a journal entry with no end. Finish the transaction — write the tool
	 * result the model is waiting for, mark the peer aborted — or the next provider call fails on a
	 * dangling tool call (pi-ai requires every toolCall to have a toolResult).
	 */
	_reconcilePeers(sessionId) {
		try {
			return this._reconcilePeersInner(sessionId);
		} catch (err) {
			// a broken journal must not take down attach/hydrate for a session (grok pre-restart review)
			console.warn(`[agent-hub] peer reconcile failed for ${String(sessionId).slice(0, 8)}: ${err?.message || err}`);
			return 0;
		}
	}

	_reconcilePeersInner(sessionId) {
		const entry = this.sessions.get(sessionId);
		if (!entry) return 0;
		// LIVE-AWARE (deepseek review 2026-10-31, P1): `liveIds: []` called every unfinished spawn "dangling",
		// so a re-hydrate while a peer was RUNNING wrote a fake "server restarted" tool result into the
		// transcript — and the peer's real result arrived later: two results for one toolCallId, the exact
		// failure this reconcile exists to prevent. The supervisor knows which peers are alive.
		const dangling = this.peers.dangling(sessionId);
		if (!dangling.length) return 0;
		// Which `subagent` calls still lack a result? `normalizeRestoredMessages` pass 3 ALREADY strips a
		// dangling tool call at load (a provider 400 otherwise), so often there is nothing left to answer —
		// then the reconcile only has to tell the TRUTH about the peer (the journal), which is exactly the
		// phantom-"running" bug from the review.
		const answered = new Set(entry.agent.state.messages.filter((m) => m.role === "toolResult").map((m) => m.toolCallId));
		const openCalls = [];
		for (const m of entry.agent.state.messages) {
			if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
			for (const part of m.content) if (part?.type === "toolCall" && part.name === "subagent" && !answered.has(part.id)) openCalls.push(part.id);
		}
		let reconciled = 0, answeredCalls = 0;
		for (const peer of dangling) {
			const callId = openCalls.shift();
			if (callId) {
				const result = buildPeerResult({ status: "aborted", peerId: peer.peerId, sessionId: peer.sessionId || null, role: peer.role, model: peer.model, error: "the server restarted while this peer was running" });
				entry.agent.state.messages.push({ role: "toolResult", toolCallId: callId, toolName: "subagent", content: [{ type: "text", text: resultText(result) }], details: result, timestamp: Date.now() });
				answeredCalls += 1;
			}
			const j = entry.peerJournal.findIndex((p) => p.peerId === peer.peerId);
			if (j >= 0) entry.peerJournal[j] = peerEnded(entry.peerJournal[j], { status: "aborted", error: "the server restarted while this peer was running" });
			reconciled += 1;
		}
		if (reconciled) {
			console.warn(`[agent-hub] reconciled ${reconciled} interrupted peer spawn(s) in ${sessionId.slice(0, 8)}${answeredCalls ? ` (${answeredCalls} tool result(s) written)` : " (the transcript had already dropped the dangling call)"}`);
			this.persistSession(sessionId, true);
		}
		return reconciled;
	}

	// ─────────────────────────────────────────────────────────────────── peers (plan-subagents.md)

	/**
	 * Spawn a peer (child session) for `parentId`. Refusals are RESULTS (a terminal error the parent
	 * model can read), never throws — a prompt that delegates in a loop must not take the server down.
	 */
	spawnPeer(parentId, { role, task, model = null, thinking = null, depth = 0 } = {}) {
		// (neon part_00 S-01) the parent id reaches store/backup boundaries — same gate as getSession
		const parent = this.sessions.get(parentId);
		if (!parent) return { ok: false, reason: "no live session to delegate from" };
		if (!role) return { ok: false, reason: "unknown role — use subagent({action:\"list\"}) to see the available roles" };
		if (parent.kind === "peer") return { ok: false, reason: "peers cannot spawn peers (depth 1)" };
		// the model SPEC travels on the record: `arena/<slug>` or a pi id (the tool arg beats the role file)
		const spec = parseModelSpec(model) || parseModelSpec(role.model) || parseModelSpec(parent.agent.state.model?.id);
		// refuse BEFORE creating a child nobody can run: an arena spec needs the CDP bridge
		if (spec?.kind === "arena" && !this.arena) {
			return { ok: false, reason: "arena peers need the CDP bridge: open arena.ai in the debugged browser (logged in) or set PI_WEB_ARENA_BRIDGE" };
		}
		const spawned = this.peers.spawn({ parentId, role, task, model: spec?.spec || null, thinking, depth });
		if (!spawned.ok) return spawned;
		// JOURNAL (D11): persisted with the parent's metadata, so status survives a restart and the boot
		// reconcile can answer a spawn the process died on.
		// the child session is created SYNCHRONOUSLY inside spawn() (before this line), so its id is
		// already known — copy it in, or the journal would only learn it later (or never, for a fast run)
		const entry = { ...spawned.record.entry, ...(spawned.record.sessionId ? { sessionId: spawned.record.sessionId } : {}) };
		parent.peerJournal = appendJournal(parent.peerJournal || [], entry, { keep: this.peerLimits.journalKeep });
		// DURABLE BEFORE THE RUN: the journal must be on disk while the child runs, or a crash leaves no
		// trace of the spawn and the boot reconcile cannot answer the dangling tool call (D11/C18)
		void this.persistSession(parentId, true)?.catch?.((err) => console.error("[hub] peer persist failed:", err?.message || err)); // (neon part_01 C-02) real promise now — catch the fire-and-forget
		return spawned;
	}

	/** The runner the supervisor drives: create the child session, prompt it, report its final text. */
	async _runPeer(peer, hooks) {
		// ONE path: an arena peer is the same session/Agent/role/journal machinery, built with a different
		// streamFn + model object (user instruction 2026-10-31). `tools: []` comes from the tool list below
		// — the bridge cannot call tools, and the streamFn prepends that fact to the prompt.
		const spec = parseModelSpec(peer.model);
		const isArena = spec?.kind === "arena";
		if (isArena && !this.arena) return { status: "error", error: "arena peers need the CDP bridge (open arena.ai in the debugged browser, or set PI_WEB_ARENA_BRIDGE)", summary: "", usage: { input: 0, output: 0, cost: 0 }, turns: 0, sessionId: null };
		const childId = crypto.randomUUID();
		const entry = this.getSession(childId, {
			...(isArena ? { model: arenaModel(spec.slug), streamFn: makeArenaStreamFn({ bridge: this.arena, slug: spec.slug, log: (m) => console.log(m) }) } : {}),
			modelId: peer.model,
			thinkingLevel: peer.thinking,
			title: `${peer.role?.name || "peer"} · ${String(peer.task || "").replace(/\s+/g, " ").slice(0, 60)}`,
			messages: [],
			role: peer.role,
			parentSession: peer.parentId,
		});
		hooks.setSession(childId);
		this.notePeerSession(peer.parentId, peer.id, childId); // the journal knows the child from second 0
		let turns = 0;
		// USAGE IS DERIVED FROM THE MESSAGES, not accumulated from events (copilot review 2026-10-31):
		// `message_end` and `turn_end` both carry the SAME assistant message, so summing every event that
		// had a `usage` double-counted the child's tokens — which also tripped the child token budget
		// early. This walks the child's own transcript, exactly like the parent's UsageBar does.
		const usageOf = () => {
			let input = 0, output = 0, cost = 0;
			for (const m of entry.agent.state.messages) {
				if (m?.role !== "assistant" || !m.usage) continue;
				input += Number(m.usage.input) || 0;
				output += Number(m.usage.output) || 0;
				cost += Number(m.usage.cost?.total ?? m.usage.cost) || 0;
			}
			return { input, output, cost };
		};
		const off = this.onEvents(childId, (ev) => {
			if (ev?.type === "turn_end") turns += 1;
			hooks.onUpdate({
				turn: ev?.type === "turn_end" ? 1 : 0,
				usage: usageOf(),
				currentTool: ev?.event?.type === "tool_execution_start" ? ev.event.toolName : null,
				lastText: extractPreviewText(entry.agent.state.messages.filter((m) => m.role === "assistant").pop()?.content || "", 200),
			});
		});
		const onAbort = () => { try { this.abort(childId); } catch { /* already gone */ } };
		peer.signal?.addEventListener?.("abort", onAbort, { once: true });
		try {
			if (peer.signal?.aborted) return { status: "aborted", error: "stopped before it started", sessionId: childId, usage: usageOf(), turns };
			await this.prompt(childId, peer.task);
			await this._awaitPeerEnd(childId, peer.signal);
			const last = [...entry.agent.state.messages].reverse().find((m) => m.role === "assistant");
			// (neon part_01 C-05) an ABORTED or EMPTY run is not "ok": stopReason "aborted" without the
			// supervisor signal, a missing/last non-assistant message, and an errorMessage are all real
			// outcomes the parent must see — the "(the peer returned no text)" fallback no longer masks
			// them as success.
			const abortedRun = peer.signal?.aborted || last?.stopReason === "aborted";
			const failed = !last || last.role !== "assistant" || !!last.errorMessage || last?.stopReason === "error";
			const status = abortedRun ? "aborted" : failed ? "error" : "ok";
			return {
				status,
				error: failed ? (last?.errorMessage || "the peer's run failed") : null,
				summary: fullTextOf(last?.content) || "(the peer returned no text)",
				usage: usageOf(), turns, sessionId: childId,
			};
		} finally {
			off();
			peer.signal?.removeEventListener?.("abort", onAbort);
			try { this.persistSession(childId, true)?.catch?.((err) => console.error("[hub] peer flush failed:", err?.message || err)); } catch { /* best effort: the child's own write */ }
		}
	}

	/** Resolve when the child stops streaming (its own run ended), or when the signal aborts. */
	_awaitPeerEnd(sessionId, signal) {
		return new Promise((resolve) => {
			const entry = this.sessions.get(sessionId);
			if (!entry) return resolve();
			let done = false;
			const finish = () => { if (done) return; done = true; off(); signal?.removeEventListener?.("abort", finish); resolve(); };
			const off = this.onEvents(sessionId, (ev) => {
				if (ev?.type === "agent_end") finish();
			});
			signal?.addEventListener?.("abort", finish, { once: true });
			// the run may already have finished between prompt() and this subscription
			if (!entry.agent.state.isStreaming) setTimeout(finish, 0);
		});
	}

	/** Peer status deltas → the PARENT's attached sockets (the strip). Rate-limited; terminal always. */
	_emitPeer(parentId, peer) {
		const now = Date.now();
		const terminal = peer?.status && peer.status !== "running";
		if (!terminal) {
			const last = this._peerEmitAt?.get(parentId) || 0;
			if (now - last < 250) return;
		}
		this._peerEmitAt ||= new Map();
		this._peerEmitAt.set(parentId, now);
		try { this.broadcast(parentId, { type: "peer", sessionId: parentId, peer }); } catch { /* no sockets */ }
	}

	/** The provider credential for an Agent (string or {key} in auth.json). One implementation. */
	_apiKeyFor(provider) {
		const auth = this.getAuth();
		const e = auth?.[provider];
		return typeof e === "string" ? e : e?.key;
	}

	/**
	 * Build a configured Agent for a session. Extracted (2026-10-31) so the FORCE KILL can replace a wedged
	 * one with an identical fresh Agent instead of muting it — streamFn, api key, system prompt and tools
	 * are wired in exactly one place.
	 */
	/** PEER PROMPT PREVIEW (user request 2026-12-2x: inspect the EXACT system prompt a subagent
	 *  starts with — the appended whole-tool list included — BEFORE spending a spawn). Rendered
	 *  through the SAME getRoles + narrowed getTools + user template path getSession uses, so what
	 *  is previewed is what the child gets. Read-only: no session created, no Agent constructed.
	 *  Returns { role, mode, tools: [names], prompt } or null for an unknown role. In `append` mode
	 *  the parent system prompt is prepended at runtime — the preview shows the role + tool part. */
	peerPromptPreview(roleName) {
		const role = this.getRoles(roleName);
		if (!role) return null;
		const tools = this.getTools("peer-prompt-preview", { kind: "peer", role, depth: 1, parentSession: null });
		const prompt = composeRolePrompt(role, {
			tools,
			cwd: this.workspaceDir,
			template: this.peerToolsTemplate ? this.peerToolsTemplate() : null,
		});
		return { role: role.name, mode: role.systemPromptMode, tools: tools.map((t) => t.name), prompt };
	}

	_makeAgent({ model, thinkingLevel = "high", systemPrompt, tools, messages, streamFn = null }) {
		const thinkingBudgets = this.getThinkingBudgets?.(); // (neon S4) omit the key when null
		const agent = new Agent({
			...(thinkingBudgets ? { thinkingBudgets } : {}),
			// the backend travels with the session (review 2026-10-31): rebuilding a peer must not silently
			// swap an arena bridge for the pi dispatcher. No explicit backend → per-call router
			// (a force-kill rebuild of a session created before a model switch keeps round-tripping
			// thought_signature once the model is Gemini).
			streamFn: streamFn || routeStreamFn,
			initialState: {
				model,
				thinkingLevel,
				messages: messages || [],
				...(systemPrompt ? { systemPrompt } : {}),
				tools: tools || [],
			},
		});
		agent.getApiKey = (provider) => this._apiKeyFor(provider);
		return agent;
	}

	/**
	 * The child session now exists: remember its id in the journal IMMEDIATELY (copilot review
	 * 2026-10-31) so the panel can open the transcript, and a retry can address the session, even if the
	 * run then dies. Without this a finished peer's view carried no `sessionId` at all.
	 */
	notePeerSession(parentId, peerId, sessionId) {
		const parent = this.sessions.get(parentId);
		if (!parent || !sessionId) return;
		const journal = parent.peerJournal || [];
		const i = journal.findIndex((p) => p.peerId === peerId);
		if (i < 0) return;
		journal[i] = { ...journal[i], sessionId };
		parent.peerJournal = journal;
		this.persistSession(parentId, false);
	}

	/** Close a peer's journal entry (called by the supervisor's caller once the result is known). */
	closePeerJournal(parentId, peerId, { status, error = null, usage = null, turns = 0, sessionId = null } = {}) {
		const parent = this.sessions.get(parentId);
		if (!parent) return;
		const journal = parent.peerJournal || [];
		const i = journal.findIndex((p) => p.peerId === peerId);
		if (i < 0) return;
		const entry = { ...journal[i], ...(sessionId ? { sessionId } : {}) }; // keep the child id (both paths)
		journal[i] = peerEnded(entry, { status: status === "ok" ? "idle" : status, error, usage, turns });
		parent.peerJournal = journal;
		this.persistSession(parentId, false);
	}

	/** Which session owns this peer (journal scan) — the fallback when the peer is not live here. */
	_parentOfPeer(peerId) {
		for (const [sessionId, entry] of this.sessions) {
			if (entry.peerJournal?.some((p) => p.peerId === peerId)) return sessionId;
		}
		return null;
	}

	/** The snapshot the UI reads (live + journal), newest first. */
	peersOf(parentId) {
		return this.peers.peersOf(parentId);
	}

	remainingPeerBudget(parentId) {
		const parent = this.sessions.get(parentId);
		return {
			spawns: Math.max(0, this.peerLimits.maxSpawnsPerParent - (parent?.peerJournal?.length || 0)),
			concurrent: Math.max(0, this.peerLimits.maxConcurrentPerParent - this.peers.liveCount(parentId)),
			concurrentGlobal: Math.max(0, this.peerLimits.maxConcurrentGlobal - this.peers.liveCount(null)),
		};
	}

	/**
	 * Control one peer. ACTOR-SCOPED (C15): only the parent may mutate, a child's own socket cannot
	 * steer itself, and a foreign session is refused. Every verb maps to the SAME hub operation a
	 * normal session uses (C14) — no parallel code path.
	 */
	async controlPeer(actorSessionId, peerId, action, arg = {}) {
		// ── session-scoped verbs FIRST (deepseek review 2026-10-31, P1): `stop-all` names no peer, and the
		// per-peer lookup below rejected the empty id — so the tool's `{action:"stop", all:true}` always
		// answered "unknown peer" while every peer kept running. Dead branch, live bug.
		if (action === "stop-all") {
			if (!this.sessions.has(actorSessionId)) return { ok: false, reason: "unknown session" };
			const touched = this.peers.cancel(actorSessionId, { treeWide: true, reason: String(arg.reason || "stopped by the user"), status: "aborted" });
			return { ok: true, stopped: touched.length, peers: this.peersOf(actorSessionId) };
		}
		// the live tree knows a running peer; the JOURNAL is the fallback (after a restart, or for a peer
		// that already finished) — so status/control keep working for the whole session lifetime (C16)
		const parentId = this.peers.parentOf(peerId) || this._parentOfPeer(peerId);
		const parent = this.sessions.get(parentId || "");
		const journalEntry = parent ? (parent.peerJournal || []).find((p) => p.peerId === peerId) : null;
		if (!parentId || !parent || !journalEntry) return { ok: false, reason: "unknown peer" };
		if (parentId !== actorSessionId) return { ok: false, reason: "only the parent session may control this peer" };
		const view = this.peers.statusOf(parentId, peerId);
		const childId = view?.sessionId || null;
		const live = this.peers.has(peerId);
		if (action === "stop") {
			if (!live) return { ok: false, reason: "this peer already finished — nothing to stop" };
			this.peers.cancel(peerId, { reason: String(arg.reason || "stopped by the user"), status: "aborted" });
			return { ok: true, peer: this.peers.statusOf(parentId, peerId) };
		}
		if (action === "stop-all") {
			const touched = this.peers.cancel(parentId, { treeWide: true, reason: "stopped by the user", status: "aborted" });
			return { ok: true, stopped: touched.length };
		}
		if (action === "steer") {
			const child = childId ? this.sessions.get(childId) : null;
			if (child?.agent.state.model?.provider === "arena") return { ok: false, reason: "an arena peer answers one request at a time — steer is not supported (stop it and delegate again with the extra guidance)" };
			if (!childId) return { ok: false, reason: "the peer has no live session to steer" };
			const r = await this.steer(childId, String(arg.text || ""));
			return { ok: r?.accepted !== false, peer: this.peers.statusOf(parentId, peerId), reason: r?.reason || null };
		}
		if (action === "extend") {
			if (!live) return { ok: false, reason: "this peer already finished — nothing to extend" };
			const r = this.peers.extend(peerId, { reason: String(arg.reason || "the user approved +10 minutes") });
			return { ok: r.ok, reason: r.reason || null, peer: r.peer || this.peers.statusOf(parentId, peerId), deadlineAt: r.deadlineAt || null, timeoutExtensions: r.timeoutExtensions ?? null };
		}
		if (action === "retry") {
			if (this.peers.has(peerId)) return { ok: false, reason: "a live peer cannot be retried — stop it first (retry must never double the spend)" };
			// in-flight latch (deepseek P2): a finished peer is not "live", so two clients could both retry
			this._peerRetrying ??= new Set();
			if (this._peerRetrying.has(peerId)) return { ok: false, reason: "this peer is already being retried" };
			this._peerRetrying.add(peerId);
			setTimeout(() => this._peerRetrying?.delete(peerId), 30000).unref?.();
			if (!childId) return { ok: false, reason: "the peer never produced a session" };
			const r = await this.retry(childId, { reason: "manual" });
			return { ok: r?.ok !== false, reason: r?.reason || null, peer: this.peers.statusOf(parentId, peerId) };
		}
		return { ok: false, reason: `unknown peer action "${action}" — use stop, steer, retry or extend` };
	}

	/**
	 * The ONE place a session's agent events are wired into the hub: runtime frames, steering, persistence
	 * triggers, broadcast, budget guards and the retry policy. Extracted from getSession (2026-10-31) so a
	 * FORCED KILL can detach a wedged run and re-bind a fresh Agent — `abort()` alone leaves a run that
	 * ignores it, and pi's own `activeRun` guard then refuses the next prompt. Returns the unsubscribe.
	 */
	_bindAgent(entry, sessionId) {
		const agent = entry.agent;
		const unsub = agent.subscribe((event) => {
			// (neon part_01 C-01) a REPLACED agent (force-kill) or a discarded session must not keep
			// mutating the entry: late events from the OLD agent would append into the NEW agent's
			// state, bump seq, and schedule retries for a run that no longer exists.
			if (entry.agent !== agent || this.sessions.get(sessionId) !== entry) return;
			entry.seq += 1;
				// runtime status (fable5 design): BOUNDARY events emit a tiny
				// {type:"runtime"} delta frame to ALL devices; message_update only
				// refreshes the in-memory lastText preview, broadcast ≤ once per 2s
				if (event.type === "agent_start") {
					entry.runtime = {
						status: "running",
						startedAt: Date.now(),
						turn: entry.agent.state.messages.filter((m) => m.role === "user").length,
						currentTool: null,
						lastText: null,
						pendingPrompts: 0,
					};
					this.emitRuntime(sessionId);
				} else if (event.type === "tool_execution_start") {
					entry.runtime.currentTool = event.toolName || null;
					this.emitRuntime(sessionId);
				} else if (event.type === "tool_execution_end") {
					entry.runtime.currentTool = null;
					this.emitRuntime(sessionId);
				} else if (event.type === "message_update" && event.message?.role === "assistant") {
					const t = (event.message.content || []).filter((c) => c.type === "text").map((c) => c.text || "").join("");
					if (t) {
						entry.runtime.lastText = t.length > 120 ? "…" + t.slice(-119) : t;
						if (!entry.previewTimer) {
							const pt = setTimeout(() => {
								entry.previewTimer = null;
								if (entry.runtime.status === "running") this.emitRuntime(sessionId);
							}, 2000);
							pt.unref?.();
							entry.previewTimer = pt;
						}
					}
				} else if (event.type === "message_end" && event.message?.role === "assistant") {
					// preview also tracks COMPLETED assistant messages — some models stream
					// tool-call text without text-type message_update deltas (deepseek DSML)
					const t = (event.message.content || []).filter((c) => c.type === "text").map((c) => c.text || "").join("");
					if (t && entry.runtime.status === "running") {
						entry.runtime.lastText = t.length > 120 ? "…" + t.slice(-119) : t;
						this.emitRuntime(sessionId);
					}
				} else if (event.type === "message_end" && event.message?.role === "user" && entry.pendingPromptMessage && event.message === entry.pendingPromptMessage) {
					// the steered message was just injected at a turn boundary — clear the
					// pending chip everywhere (reference equality: pi re-emits the SAME object)
					entry.pendingPromptMessage = null;
					entry.pendingPrompt = null;
					entry.followUpCount = 0;
					entry.runtime.pendingPrompts = 0;
					this.emitRuntime(sessionId);
					this.emitSteering(sessionId);
				} else if (event.type === "agent_end") {
					if (entry.previewTimer) { clearTimeout(entry.previewTimer); entry.previewTimer = null; }
					// (thinking-budget fix 2026-12-31) THE missing notice for "thinking stopped without any
					// notice": a turn that ends with stopReason "length" means the response ceiling was hit
					// MID-GENERATION — with no thinking budget the reasoning phase can consume ALL of
					// max_tokens (it shares the ceiling with the answer), so the visible symptom is a turn
					// that just stops. Surface it once per turn as a note, with the fix hint.
					const lastAssistant = [...(entry.agent?.state?.messages || [])].reverse().find((m) => m?.role === "assistant");
					if (lastAssistant?.stopReason === "length") {
						try { this.broadcast(sessionId, { type: "note", note: "⚠ the model hit its max-tokens ceiling mid-generation (stopReason: length) — with no thinking budget the reasoning phase can consume the whole response. Set per-model samplingParamsByThinkingLevel (models.json) or global thinkingBudgets (settings.json)." }); } catch { /* no sockets */ }
					}
					// phantom-streaming guard (killstop test 2026-10-23): after ABORT pi's
					// state.isStreaming stayed true indefinitely — any device attaching in
					// that window saw a frozen "streaming" transcript that never updates
					// (no further events come). The terminal event is ground truth.
					// ONE implementation (main's _settleRuntime refactor): the retry
					// feature's note rides along so an alive-sessions row still previews
					// WHY the run failed.
					const { lastA, failed } = this._settleRuntime(sessionId, entry, { lastText: entry.retryNote || null });
					// RETRY policy (2026-10-23): a run that ended in an error either gets a
					// scheduled auto-retry (rate limit / network / transient 5xx — see
					// _isRetryableError) or stops retrying. The counter resets on success and
					// on every user action (prompt/steer/abort/edit/retry), so it only ever
					// chains consecutive failures of the same turn.
					if (failed) this._maybeScheduleAutoRetry(entry, sessionId, lastA);
					else { entry.retryAttempts = 0; entry.retryNote = null; entry.retryGivenUp = false; entry.retryPending = null; }
				}
				const payload = { type: "agent-event", sessionId, seq: entry.seq, event };
				// liveness heartbeat for the zombie self-heal (grok Q1): multi-turn runs
				// legitimately dip pi's isStreaming false between LLM calls — only a run
				// that has been QUIESCENT for the staleness floor is a zombie
				entry.lastEventAt = Date.now();
				// attach() buffering hook (2026-10-21: replaces the old global
				// this.broadcast swap, which was not reentrant when two attaches overlapped)
				if (entry.buffer) entry.buffer.push(payload);
				else this.broadcast(sessionId, payload);
				// SSE subscribers fan out from a per-session set (2026-10-21 P2 fix:
				// onEvents no longer wraps/restores the shared broadcast)
				const subs = this.subscribers.get(sessionId);
				if (subs) for (const cb of [...subs]) { try { cb({ type: "agent-event", event }); } catch { /* listener error — drop */ } }
				entry.lastActivity = Date.now();
				// persistence triggers: user message immediately; everything else debounced —
				// EXCEPT agent_end: the turn boundary flushes NOW (2026-10-22 postmortem:
				// the final reply of a turn was lost when the server was hard-killed while
				// the 400ms-debounced 5MB put was still in flight; a turn boundary is the
				// one point users cannot afford to lose)
				if (event.type === "message_end" && event.message?.role === "user") {
					void this.persistSession(sessionId, true).catch((err) => console.error("[hub] persist failed:", err?.message || err));
				} else if (event.type === "agent_end") {
					void this.persistSession(sessionId, true).catch((err) => console.error("[hub] persist failed:", err?.message || err));
				} else if (event.type === "message_end") {
					this.persistSession(sessionId, false);
				}
		});
		return unsub; // (neon part_01 C-01) the JSDoc promised this — force-kill/discard/evict call it
	}

	persistSession(sessionId, immediate = false) {
		const entry = this.sessions.get(sessionId);
		if (!entry) return Promise.resolve(); // (neon follow-up) callers chain .catch on the return
		if (immediate) {
			return this._writeSession(sessionId); // (neon part_01 C-02) the REAL persist promise — await it
		}
		// (neon part_01 R-01) the OLD code reset BOTH timers on every event: a burst of message_end
		// every <400ms postponed the flush INDEFINITELY (maxWait never fired) and a single event
		// double-flushed 2s later. The debounce resets per event; maxWait starts ONCE per dirty
		// period and is cleared by the flush itself (in _writeSession).
		if (!entry.persistMaxTimer) {
			entry.persistMaxTimer = setTimeout(() => {
				void this._writeSession(sessionId)?.catch?.((err) => console.error("[hub] persist failed:", err?.message || err));
			}, 2000);
		}
		clearTimeout(entry.persistTimer);
		entry.persistTimer = setTimeout(() => {
			void this._writeSession(sessionId)?.catch?.((err) => console.error("[hub] persist failed:", err?.message || err));
		}, 400); // debounced
	}

	_writeSession(sessionId) {
		const entry = this.sessions.get(sessionId);
		if (!entry) return Promise.resolve();
		clearTimeout(entry.persistTimer); // (neon part_01 R-01) a real flush clears BOTH — no duplicate save
		clearTimeout(entry.persistMaxTimer);
		entry.persistTimer = null;
		entry.persistMaxTimer = null;
		if (this.discarded.has(sessionId)) return Promise.resolve(); // deleted — never resurrect (grok r3 Q3)
		const state = entry.agent.state;
		// (neon part_01 C-02 follow-up) EVERY path returns a promise — persistSession(immediate) chains
		// .catch on it, and a bare `return` here crashed the caller with TypeError on .catch
		if (!state.messages.some((m) => m.role === "user")) return Promise.resolve(); // nothing to persist — empty/model-only sessions must not pollute the list (grok r3 Q5)
		const now = new Date().toISOString();
		const firstUser = state.messages.find((m) => m.role === "user");
		const title = firstUser ? extractPreviewText(firstUser.content) || "Session" : "Session";
				const metadata = this._buildMetadata(sessionId);
				if (!entry.createdAt) entry.createdAt = now;
				// PERSIST REDACTED (external review I2, 2026-10-28): the file used to receive `state.messages`
				// verbatim, so an inline image wrote ~0.75 bytes of base64 per image byte ON DISK — measured at
				// 526 KB of base64 inside one session file — and the "browser keeps its images" retention was a
				// lie, because the file is written either way. The file now holds `{type:"image", mimeType,
				// hash, bytes}` and the bytes live in the media store (disk when this session's retention is
				// "server", memory only otherwise). `_ensureEntry` hydrates them back at load; a session whose
				// bytes are gone is re-attachable from the device that still holds them.
				const { messages: toWrite } = redactImageData(state.messages, { store: this.media, persist: this.mediaPersistFor(sessionId) });
				const lines = [JSON.stringify(metadata)];
		// FULL message objects (2026-10-22): the old {role, content, timestamp}
		// projection stripped toolResult.toolCallId/toolName — after a restart the
		// rehydrated history produced tool messages without tool_call_id → provider
		// 400 on the first prompt ("missing field tool_call_id", nvidia NIM).
		// stopReason/errorMessage/usage also survive now, so the UI renders errors
		// and tool rows correctly after reload.
		for (const m of toWrite) {
			const out = { ...m };
			if (!out.timestamp) out.timestamp = Date.now();
			lines.push(JSON.stringify(out));
		}
		// (neon part_01 C-02) the REAL persist promise — Promise.resolve normalizes test stubs that
		// return undefined; log + RETHROW so awaiting callers (retry/compact) see the failure and
		// fire-and-forget callers must attach their own .catch
		return Promise.resolve(this.persist(sessionId, lines.join("\n") + "\n")).catch((err) => {
			console.error(`Failed to persist session ${sessionId}:`, err);
			throw err;
		});
	}

	/** Queue a mid-run send as STEERING: held in pi-agent-core's steering queue
	 *  and injected at the next turn boundary — after the current
	 *  thinking/toolcall completes, before the next assistant response
	 *  (getSteeringMessages drains after each turn_end; followUp() would wait for
	 *  the whole run to END). Depth 1: one pending message, editable/cancellable
	 *  from any device. */
	_steer(entry, sessionId, content, images) {
		if (entry.compacting) return { accepted: false, queued: false, reason: "compaction in progress — try again shortly" };
		if (entry.followUpCount >= 1) {
			return { accepted: false, queued: false, reason: "A steering message is already pending — cancel or edit it first." };
		}
		entry.followUpCount += 1;
		const msg = {
			role: "user",
			content: images?.length ? [{ type: "text", text: content }, ...images] : content,
			timestamp: Date.now(),
		};
		entry.pendingPromptMessage = msg; // reference — consumed on message_end
		entry.pendingPrompt = { text: content, images: images || [], queuedAt: msg.timestamp };
		entry.agent.steer(msg);
		entry.runtime.pendingPrompts = (entry.runtime.pendingPrompts || 0) + 1;
		this.emitRuntime(sessionId); // other devices see "running · +1 queued"
		this.emitSteering(sessionId); // pending chip on every attached device
		return { accepted: true, queued: true };
	}

	/** Public steer entry (WS {type:"steer"}): the client says "hold this". If no
	 *  run is live (stale chip / the run just ended), deliver as a normal prompt
	 *  instead of parking a message that would only run at the NEXT run's start.
	 *  Async: server.mjs chains .then on the reply. */
	async steer(sessionId, content, images) {
		const entry = this.sessions.get(sessionId);
		if (!entry) return { accepted: false, queued: false, reason: "no live session" };
		if (!entry.agent.state.isStreaming) return this.prompt(sessionId, content, images);
		return this._steer(entry, sessionId, content, images);
	}

	async prompt(sessionId, content, images) {
		const entry = this.getSession(sessionId);
		// a user-initiated send ends any auto-retry chain (the user is driving again)
		this._cancelAutoRetry(entry);
		entry.retryAttempts = 0;
		entry.retryNote = null;
		// NOTE: no fast path here — "prompt" means "start a run". A send while a run
		// is streaming arrives as hub.steer() (the client says so); a prompt that
		// races a run just starting takes the lock and the in-lock check below
		// converts it to a steer. The old fast path here misrouted post-Stop sends
		// (client idle, server still unwinding) into leftover steers that never ran
		// (grok review P1).
		// per-session mutex: two devices prompting an IDLE session concurrently
		// would both pass the isStreaming check and race agent.prompt (which
		// throws on concurrent prompts). Serialized; the in-lock steer path
		// handles a run that started while this call waited.
		const epochAtCall = entry.mutateEpoch || 0;
		const prev = entry.promptLock || Promise.resolve();
		const run = async () => {
			if ((entry.mutateEpoch || 0) !== epochAtCall) return { accepted: false, queued: false, reason: "session was rewritten while this prompt was queued — dropped" };
			if (entry.compacting) return { accepted: false, queued: false, reason: "compaction in progress — try again shortly" };
			if (entry.agent.state.isStreaming) {
				return this._steer(entry, sessionId, content, images);
			}
			// repair dangling toolCalls (no matching toolResult) — ONLY when idle: a
			// mid-run repair would strip the live in-flight toolCall and corrupt the
			// active turn (grok r3: the old version ran BEFORE the isStreaming check)
			const msgs = entry.agent.state.messages;
			for (let i = msgs.length - 1; i >= 0; i--) {
				const m = msgs[i];
				if (m.role !== "assistant") continue;
				const trIds = new Set(msgs.filter((x) => x.role === "toolResult").map((x) => x.toolCallId));
				const filtered = Array.isArray(m.content) ? m.content.filter((p) => p.type !== "toolCall" || trIds.has(p.id)) : m.content;
				if (Array.isArray(m.content) && filtered.length !== m.content.length) {
					msgs[i] = { ...m, content: filtered.length > 0 ? filtered : [{ type: "text", text: "(tool call interrupted by error)" }] };
				}
				break; // only the last assistant message
			}
			await this._withLlmSlot(() => entry.agent.prompt(content, images));
			return { accepted: true, queued: false };
		};
		entry.stopToken = null; // (2026-12-2x) a NEW run invalidates any pending Stop escalation
		const next = prev.then(run, run);
		entry.promptLock = next.then(() => undefined, () => undefined);
		return next;
	}

	/** Error classes worth retrying automatically: the request never produced a
	 *  usable response (rate limit, network, transient 5xx). NOT retryable: auth /
	 *  invalid-key, context overflow, aborts — retrying those burns quota for
	 *  nothing. Matched on the provider error string (pi encodes provider failures
	 *  as an assistant message with stopReason "error" + errorMessage). */
	_isRetryableError(msg) {
		const s = String(msg?.errorMessage || "").toLowerCase();
		if (!s) return false;
		if (/401|403|unauthorized|invalid.?api.?key|authentication|permission/.test(s)) return false;
		if (/context length|too many tokens|maximum context|context.?window/.test(s)) return false;
		if (/429|too many requests|rate.?limit|quota exceeded|overloaded|capacity|max_wait_ms|queue.*limit reached|temporarily overloaded/.test(s)) return true;
		if (/500|502|503|504|bad gateway|service unavailable|gateway timeout|internal server error/.test(s)) return true;
		if (/econnreset|econnrefused|etimedout|epipe|enotfound|eai_again|socket hang up|fetch failed|network|connection (reset|closed|error)|timeout/.test(s)) return true;
		return false;
	}

	/** Auto-retry config (per hub; the client pushes its setting at attach/change). */
	setAutoRetry(cfg = {}) {
		const numberOr = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
		this.autoRetry = {
			enabled: cfg.enabled !== undefined ? !!cfg.enabled : !!this.autoRetry?.enabled,
			attempts: Math.max(0, Math.min(10, numberOr(cfg.attempts ?? this.autoRetry?.attempts, AUTO_RETRY_DEFAULTS.attempts))),
			delayMs: Math.max(0, Math.min(60000, numberOr(cfg.delayMs ?? this.autoRetry?.delayMs, AUTO_RETRY_DEFAULTS.delayMs))),
			maxDelayMs: Math.max(0, Math.min(300000, numberOr(cfg.maxDelayMs ?? this.autoRetry?.maxDelayMs, AUTO_RETRY_DEFAULTS.maxDelayMs))),
		};
		// A1 (reviewer1 #3, user report "cannot cancel auto-retry"): disabling must
		// also cancel ALREADY-SCHEDULED timers — the old code left entry.retryTimers
		// running and the callbacks never re-checked `enabled`, so a disable during a
		// 30 s Retry-After wait still fired. Cancel every session's pending retry.
		if (!this.autoRetry.enabled) {
			for (const [sid, e] of this.sessions) {
				if (!e.retryPending && !e.retryTimer) continue;
				this._cancelAutoRetry(e);
				e.retryNote = null;
				e.retryGivenUp = false;
				this.emitRuntime(sid);
			}
		}
		return { ...this.autoRetry };
	}

	/** Clear a session's pending auto-retry (timer + runtime marker + epoch bump).
	 *  Pure state clear — callers own retryNote cleanup + emitRuntime. The epoch
	 *  bump makes any timer callback that somehow still fires a no-op. */
	_cancelAutoRetry(entry) {
		if (entry?.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
		if (entry?.retryPending) { entry.retryPending = null; entry.retryEpoch = (entry.retryEpoch || 0) + 1; }
	}

	/** CANCEL the pending auto-retry of one session (new WS "cancel-retry", UI
	 *  Cancel button): cancels THIS pending retry only — auto-retry stays enabled
		*  for future failures, and the failed turn stays as-is (plain error + Retry). */
	cancelPendingRetry(sessionId) {
		const entry = this.sessions.get(sessionId);
		if (!entry) return { ok: false, reason: "no live session" };
		const had = !!entry.retryPending || !!entry.retryTimer;
		this._cancelAutoRetry(entry);
		entry.retryNote = null;
		entry.retryGivenUp = false;
		this.emitRuntime(sessionId);
		return { ok: true, cancelled: had };
	}

	/** Schedule ONE more attempt when a run died of a retryable error. Chained
	 *  attempts are capped by cfg.attempts; any user action (prompt/steer/abort/
	 *  edit/retry) and any success resets the counter, so it only ever retries the
	 *  same failing turn. */
	_maybeScheduleAutoRetry(entry, sessionId, failedMessage) {
		const cfg = this.autoRetry || { enabled: false };
		if (!cfg.enabled || !this._isRetryableError(failedMessage)) return;
		if (this.discarded.has(sessionId)) return;
		if ((entry.retryAttempts || 0) >= cfg.attempts) {
			entry.retryNote = `auto-retry gave up after ${cfg.attempts} attempt(s) — press Retry to try again`;
			entry.retryGivenUp = true;
			entry.retryPending = null;
			console.warn(`[retry] ${sessionId}: ${entry.retryNote}`);
			this.emitRuntime(sessionId);
			return;
		}
		// Default waits are 3s, 6s, 9s, 10s, 30s (custom base delays use exponential
		// backoff). Retry-After wins when longer (bounded to 5 min); bounded jitter
		// prevents lockstep. The countdown uses the actual waitMs.
		const nextAttempt = (entry.retryAttempts || 0) + 1;
		const { waitMs } = retryWaitMs({
			attempt: nextAttempt, delayMs: cfg.delayMs, maxDelayMs: cfg.maxDelayMs,
			errorMessage: failedMessage?.errorMessage,
		});
		entry.retryNote = `retrying (${nextAttempt}/${cfg.attempts})…`;
		entry.retryGivenUp = false;
		this._cancelAutoRetry(entry);
		const epoch = (entry.retryEpoch = (entry.retryEpoch || 0) + 1);
		// RUNTIME EXPOSURE (auto-retry UI 2026-10-24): the pending retry ships on the
		// runtime frame — every device renders the same server-driven countdown;
		// retryAt (epoch ms) lets clients tick locally without server pushes.
		entry.retryPending = { attempt: nextAttempt, attempts: cfg.attempts, retryAt: Date.now() + waitMs, delayMs: waitMs, epoch };
		console.log(`[retry] ${sessionId}: scheduling ${nextAttempt}/${cfg.attempts} in ${(waitMs / 1000).toFixed(1)}s — ${String(failedMessage?.errorMessage || "transient error").slice(0, 180)}`);
		this.emitRuntime(sessionId);
		entry.retryTimer = setTimeout(() => {
			entry.retryTimer = null;
			// FIRE-TIME GUARDS (A2): enabled may have been flipped off, the session
			// discarded or compaction started AFTER scheduling — re-check live, and an
			// epoch mismatch means cancel/disable superseded this timer.
			if (!this.autoRetry?.enabled || this.discarded.has(sessionId) || entry.compacting || entry.retryPending?.epoch !== epoch) {
				entry.retryPending = null;
				entry.retryNote = null;
				this.emitRuntime(sessionId);
				return; // NO attempt burned
			}
			entry.retryPending = null;
			this.emitRuntime(sessionId);
			// The attempt counter commits HERE, synchronously at dispatch (A2): the
			// fire-time guards above already cleared refused cases (disabled/discarded/
			// compacting), so a burn here is a real dispatch. Committing in .then()
			// instead would lag behind the NEXT failure's agent_end (retry's promise
			// resolves at run end) and the cap check would under-count → over-run.
			entry.retryAttempts = nextAttempt;
			const onDispatchFailure = (reason) => {
				const why = String(reason || "unknown dispatch failure").slice(0, 220);
				console.warn(`[retry] ${sessionId}: dispatch ${nextAttempt}/${cfg.attempts} failed: ${why}`);
				// A newer prompt/abort/edit resets retryAttempts; never resurrect a stale chain.
				if (entry.retryAttempts !== nextAttempt || !this.autoRetry?.enabled || this.discarded.has(sessionId)) return;
				if (nextAttempt >= cfg.attempts || /nothing to retry|no live session/i.test(why)) {
					entry.retryNote = `auto-retry dispatch failed after ${nextAttempt} attempt(s): ${why} — press Retry`;
					entry.retryGivenUp = true;
					entry.retryPending = null;
					this.emitRuntime(sessionId);
					return;
				}
				// A refusal/throw before the model run used to stop the whole chain silently.
				// Keep the committed attempt, but schedule the next one with the original 503.
				this._maybeScheduleAutoRetry(entry, sessionId, failedMessage);
			};
			this.retry(sessionId, { reason: "auto" })
				.then((r) => { if (r?.ok === false) onDispatchFailure(r.reason); })
				.catch((err) => onDispatchFailure(err?.message || err));
		}, waitMs);
		if (typeof entry.retryTimer?.unref === "function") entry.retryTimer.unref();
	}

	/** Drop the artifacts of a FAILED step from the tail so the transcript can be
	 *  continued: the trailing assistant message(s) with stopReason error/aborted,
	 *  plus toolResults left orphaned (their assistant toolCall was dropped).
	 *  Returns how many messages were removed. */
	_dropFailedTail(entry) {
		const msgs = entry.agent.state.messages;
		let dropped = 0;
		for (;;) {
			const last = msgs[msgs.length - 1];
			if (!last) break;
			const failedAssistant = last.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted");
			const orphanResult = last.role === "toolResult" && !msgs.slice(0, -1).some((m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((p) => p.type === "toolCall" && p.id === last.toolCallId));
			// DEAD-END assistant (user report 2026-10-24): stopReason "toolUse" whose
			// toolCall was already stripped (hydration/prompt repair) — pi cannot
			// continue() from an assistant tail, so leaving it in place forces the
			// RESEND fallback (full wipe to the user turn). Pop it so retry
			// continues from the user turn instead. A HEALTHY assistant (stopReason
			// "stop"/"aborted" with text, or toolUse that still has calls) never
			// matches — retry must not regenerate healthy turns.
			const deadEndAssistant = last.role === "assistant" && last.stopReason === "toolUse" && Array.isArray(last.content) && !last.content.some((p) => p.type === "toolCall");
			if (!failedAssistant && !orphanResult && !deadEndAssistant) break;
			msgs.pop();
			dropped++;
		}
		if (dropped) {
			// (neon part_01 C-11) the rewrite point is the length AFTER the pops but BEFORE the
			// synthetic toolResults are appended: everything at/after this index is new-or-replaced
			// for the client, everything below it is identity-stable. The old code passed msgs.length
			// AFTER the insertion — clients kept their stale failed messages at those indices.
			const firstChanged = msgs.length;
			// REPAIR v2 (user report 2026-10-24: "toolcall and assistant turn removed
			// after clicking retry after 429"): a run that died mid-tool-round leaves
			// an assistant message whose toolCall never got a toolResult. The old
			// repair STRIPPED the dangling call — leaving the transcript ending on an
			// ASSISTANT message; retry()'s canContinue check (user/toolResult only)
			// then fell into the RESEND fallback, which truncates the whole turn back
			// to the user message. Thinking + tool round wiped. Now: keep the
			// assistant message and SYNTHESIZE an interrupted toolResult per dangling
			// call (pi's createToolResultMessage shape, isError) — the transcript
			// stays protocol-valid AND continue()-able: the model sees the
			// interrupted result and re-plans, i.e. exactly "retry from the toolcall
			// after removing the 429 message".
			const trIds = new Set(msgs.filter((x) => x.role === "toolResult").map((x) => x.toolCallId));
			for (let i = msgs.length - 1; i >= 0; i--) {
				const m = msgs[i];
				if (m.role !== "assistant") continue;
				if (Array.isArray(m.content)) {
					const dangling = m.content.filter((p) => p.type === "toolCall" && !trIds.has(p.id));
					for (const tc of dangling) {
						msgs.push({
							role: "toolResult",
							toolCallId: tc.id,
							toolName: tc.name,
							content: [{ type: "text", text: "(tool call interrupted by error — recovered by retry)" }],
							isError: true,
							timestamp: Date.now(),
						});
					}
				}
				break; // only the LAST assistant can dangle — earlier rounds are paired, else the run would have failed there
			}
			entry.mutateEpoch = (entry.mutateEpoch || 0) + 1;
			this._bumpRewrite(entry, firstChanged); // (see above) the post-pop length, NOT the post-insert length
		}
		return dropped;
	}

	/** RETRY (2026-10-23, user request): resume a failed run AT THE FAILURE POINT
	 *  instead of re-sending the user prompt. The old client-side retry appended a
	 *  SECOND user message (and for server-side sessions mutated a mirror the server
	 *  never saw). Here: drop the 429/error message, then agent.continue() — pi
	 *  re-issues the failed model call against the SAME transcript, so the user turn
	 *  stays exactly once and tool calls that already completed are NOT re-run.
	 *  Versions are untouched: an ✎ edit whose resubmit hit a 429 keeps its parked
	 *  delta and simply continues, as if the error had not happened. */
	async retry(sessionId, { reason = "manual" } = {}) {
		const entry = this.sessions.get(sessionId);
		if (!entry) return { ok: false, reason: "no live session" };
		if (entry.compacting) return { ok: false, reason: "compaction in progress — try again shortly" };
		if (entry.agent.state.isStreaming) return { ok: false, reason: "a run is already streaming" };
		if (reason !== "auto") { this._cancelAutoRetry(entry); entry.retryAttempts = 0; entry.retryNote = null; entry.retryGivenUp = false; }
		const dropped = this._dropFailedTail(entry);
		// refuse when nothing failed — retry must never regenerate a healthy turn
		if (dropped === 0) return { ok: false, reason: "nothing to retry (the transcript does not end in a failed turn)" };
		const msgs = entry.agent.state.messages;
		const tail = msgs[msgs.length - 1];
		const canContinue = !!tail && (tail.role === "user" || tail.role === "toolResult");
		if (!canContinue && !msgs.some((m) => m.role === "user")) return { ok: false, reason: "nothing to retry — no user turn in this session" };
		if (dropped > 0) { await this.persistSession(sessionId, true); this.broadcastState(sessionId); }
		const run = async () => {
			if (entry.agent.state.isStreaming) return { ok: false, reason: "a run is already streaming" };
			entry.runtime = { ...entry.runtime, status: "running", startedAt: Date.now(), turn: 0, currentTool: null, lastText: reason === "auto" ? "retrying…" : "retrying…", pendingPrompts: entry.pendingPrompt ? 1 : 0 };
			this.emitRuntime(sessionId);
			if (canContinue) {
				await this._withLlmSlot(() => entry.agent.continue());
				return { ok: true, mode: "continue", dropped };
			}
			// fallback (the tail is an assistant message): re-send the last user turn —
			// dropping it first so the retried run does NOT duplicate it
			let uIdx = -1;
			for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === "user") { uIdx = i; break; }
			if (uIdx < 0) return { ok: false, reason: "nothing to retry" };
			const u = msgs[uIdx];
			const text = typeof u.content === "string" ? u.content : u.content.filter((b) => b?.type === "text").map((b) => b.text || "").join("\n");
			// the transcript may hold hash-only image parts (persisted redacted) — hydrate for the model,
			// and never send a data-less part (external review I2: the bytes may be gone under browser retention)
			const { images, missing } = this.hydrateImages(Array.isArray(u.content) ? u.content.filter((b) => b?.type === "image") : []);
			if (missing.length) console.warn(`[agent-hub] retry ${sessionId.slice(0, 8)}: ${missing.length} image(s) have no bytes — resending without them`);
			entry.agent.state.messages = msgs.slice(0, uIdx);
			await this._withLlmSlot(() => entry.agent.prompt(text, images.length ? images : undefined));
			return { ok: true, mode: "resend", dropped };
		};
		entry.stopToken = null; // (2026-12-2x) a NEW run invalidates any pending Stop escalation
		const prev = entry.promptLock || Promise.resolve();
		const next = prev.then(run, run);
		entry.promptLock = next.then(() => undefined, () => undefined);
		return next;
	}

	abort(sessionId) {
		// debounce (grok Q5): Kill-spam overlapped timeouts, redundant library
		// flag writes and broadcast storms — one in-flight kill per session
		this._aborting ??= new Set();
		if (this._aborting.has(sessionId)) return;
		this._aborting.add(sessionId);
		setTimeout(() => this._aborting.delete(sessionId), 7000).unref?.();
		const entry = this.sessions.get(sessionId);
		if (!entry) return;
		// (2026-12-2x) scope the stop-escalation to THIS run: the settle poller and the 6s backstop
		// keyed on the session alone, so a NEW run started within the grace window was settled
		// mid-thinking or FORCE-KILLED ("the model's thinking stopped unexpectedly"). Any new
		// prompt/retry nulls stopToken — stale timers become no-ops; a wedged run (nothing new
		// started) is still escalated exactly as designed.
		const stopToken = (entry.stopToken = {});
		this._cancelAutoRetry(entry); // an explicit Stop cancels any pending auto-retry
		entry.retryAttempts = 0;
		entry.retryNote = null;
		// STOP = stop EVERYTHING (user report 2026-10-23: with a pending steer the
		// chat "was not stopped" — the queued message survived the abort and injected
		// into the next run). Clear pi's steering queue + the hub's pending payload
		// on explicit abort; all devices resync via the steering frame below.
		try { entry.agent.clearSteeringQueue?.(); } catch { /* older core */ }
		if (entry.pendingPrompt || entry.pendingPromptMessage) {
			entry.pendingPrompt = null;
			entry.pendingPromptMessage = null;
			entry.runtime.pendingPrompts = 0;
			this.emitSteering(sessionId);
		}
		try { entry.agent.abort(); } catch { /* already dead */ }
		// KILL ARCHITECTURE (LFP zombie 2026-10-23): abort alone is NOT enough when
		// the run wedged on a tool promise — pi's flag flips but agent_end never
		// fires, so runtime.status stayed "running" forever (the session "cannot
		// be killed"). Retry chain: settle once pi's flag drops (1.5s, retry 2.5s),
		// then a HARD BACKSTOP at 6s that settles REGARDLESS of the flag (grok Q3:
		// the flag can stick TRUE with no agent_end — the self-heal skips because
		// !isStreaming is false, so the kill backstop is the only closer for the
		// original phantom case; _settleRuntime writes the flag as documented
		// last-resort for the library bug).
		// a tunable grace (PI_WEB_KILL_GRACE_MS) so tests can drive the whole escalation quickly
		const grace = Math.max(20, Number(this.killGraceMs ?? process.env.PI_WEB_KILL_GRACE_MS) || 6000);
		const t0 = Date.now();
		const trySettle = (delay) => setTimeout(() => {
			const e = this.sessions.get(sessionId);
			if (!e || e.stopToken !== stopToken || e.runtime?.status === "idle") return;
			if (!e.agent.state.isStreaming) this._settleRuntime(sessionId, e);
			else if (Date.now() - t0 < grace) trySettle(Math.round(grace * 0.4)); // the comment said "one retry" but this recursed UNBOUNDED — now bounded by the grace window
		}, Math.round(grace * 0.25)).unref?.();
		trySettle(Math.round(grace * 0.25));
		setTimeout(() => {
			const e = this.sessions.get(sessionId);
			if (!e || e.stopToken !== stopToken) return; // a new run started — never kill it for the old Stop
			if (e.runtime?.status !== "idle") this._forceKill(sessionId, `still streaming ${(grace / 1000).toFixed(1)}s after Kill`);
			void this.persistSession(sessionId, true)?.catch?.((err) => console.error("[hub] kill-flush failed:", err?.message || err));
		}, grace).unref?.();
	}

	setModel(sessionId, modelId, provider) {
		const entry = this.getSession(sessionId);
		const model = this._getModel(modelId, provider);
		if (model) {
			entry.agent.state.model = model;
			entry.agent.state.thinkingLevel = clampThinkingLevelForModel(model, entry.agent.state.thinkingLevel);
			entry.model = model;
			entry.thinkingLevel = entry.agent.state.thinkingLevel;
			this.persistSession(sessionId, true);
		}
		return !!model;
	}

	setThinkingLevel(sessionId, level) {
		// getSession (not sessions.get): a FRESH session has no store entry yet —
		// the old unguarded sessions.get crashed on entry.agent (2026-10-21 e2e)
		const entry = this.getSession(sessionId);
		const clamped = clampThinkingLevelForModel(entry.agent.state.model, level);
		entry.agent.state.thinkingLevel = clamped;
		entry.thinkingLevel = clamped;
	}

	/** Subscribe to a session's events (for SSE clients). Returns unsubscribe —
	 *  idempotent, removes ONLY its own callback. 2026-10-21 P2 fix: the old
	 *  implementation wrapped/restored the shared this.broadcast, so with two
	 *  overlapping subscribers the first unsubscribe stopped the second one's
	 *  delivery (and the reverse order restored a closed subscriber's wrapper). */
	onEvents(sessionId, callback) {
		this.getSession(sessionId); // ensure agent exists
		let subs = this.subscribers.get(sessionId);
		if (!subs) { subs = new Set(); this.subscribers.set(sessionId, subs); }
		subs.add(callback);
		return () => {
			const s = this.subscribers.get(sessionId);
			if (!s) return;
			s.delete(callback);
			if (s.size === 0) this.subscribers.delete(sessionId);
		};
	}

	/** Snapshot for attaching clients (cold sessions). Mid-run attachers get the
	 *  in-flight streamingMessage + pending tool calls too (grok r3 Q1). */
	/**
	 * EGRESS redaction (plan §2.2b, 2026-10-25): every frame that leaves the process replaces inline
	 * image base64 with {hash, bytes} + an address on the media route. The session FILE and the model
	 * input keep the bytes — only what travels loses them. Content-addressed, so it is idempotent;
	 * the WeakMap makes it once per message object (a live turn re-sends whole state frames, and
	 * re-redacting the same object must not re-decode 8 photos).
	 */
	redactMessages(messages, sessionId = null) {
		if (!Array.isArray(messages) || !messages.length) return messages;
		// CACHE PER MESSAGE OBJECT, never per array (grok review 2026-10-25, blocker 4):
		// `state.messages` is one long-lived array that the agent PUSHES into — caching the container
		// would freeze the transcript at its first-redacted length and hide every later turn.
		this._redactedMsg ||= new WeakMap();
		let changed = false;
		const out = messages.map((m) => {
			if (!Array.isArray(m?.content)) return m;
			const hit = this._redactedMsg.get(m);
			// a CACHED twin still counts as "changed" for THIS call, or a transcript that was redacted
			// once would be returned as the ORIGINAL array (with the inline base64 back) on every later
			// egress — the leak this whole file exists to prevent (caught by L14 in the suite).
			if (hit) { changed ||= hit !== m; return hit; }
			const redacted = redactImageData([m], { store: this.media, persist: this.mediaPersistFor(sessionId) }).messages[0];
			if (redacted !== m) this._redactedMsg.set(m, redacted);
			changed ||= redacted !== m;
			return redacted;
		});
		return changed ? out : messages;
	}

	/**
	 * RETENTION (Settings → Data use → Image storage): false = keep bytes in memory only.
	 * Sets the DEFAULT for sessions nobody has expressed an opinion about (the Settings dialog and
	 * the media POST route use it); a per-session choice goes through `setMediaRetention`.
	 */
	setMediaPersist(persist) {
		this.mediaDefaultPersist = persist !== false;
		return this.mediaDefaultPersist;
	}

	/** One attached device's retention choice for one session (called from the WS frame). */
	setMediaRetention(sessionId, requesterId, mode) {
		if (!sessionId) return this.mediaDefaultPersist;
		const key = String(requesterId || "default");
		let byRequester = this.mediaRetention.get(sessionId);
		if (!byRequester) { byRequester = new Map(); this.mediaRetention.set(sessionId, byRequester); }
		byRequester.set(key, mode === "browser" ? "browser" : "server");
		const entry = this.sessions.get(sessionId);
		if (entry) entry.retention = mode === "browser" ? "browser" : "server"; // sticky for the session
		return this.mediaPersistFor(sessionId);
	}

	/** A requester went away (socket closed): its vote no longer counts, the sticky choice stays. */
	clearMediaRetention(requesterId) {
		const key = String(requesterId || "default");
		for (const [sessionId, byRequester] of this.mediaRetention) {
			byRequester.delete(key);
			if (!byRequester.size) this.mediaRetention.delete(sessionId);
		}
	}

	/** The retention in force for ONE session — "browser" wins (strictest: never write the bytes). */
	mediaPersistFor(sessionId) {
		const byRequester = sessionId ? this.mediaRetention.get(sessionId) : null;
		if (byRequester) for (const mode of byRequester.values()) if (mode === "browser") return false;
		const entry = sessionId ? this.sessions.get(sessionId) : null;
		if (entry?.retention) return entry.retention !== "browser";
		return this.mediaDefaultPersist;
	}

	/**
	 * User-turn images for a MODEL call: hydrate hashes from the store and DROP parts whose bytes are
	 * gone — a data-less image part reaches the provider as a broken block. `missing` lets the caller
	 * tell the user to re-attach instead of silently sending a text-only turn.
	 */
	hydrateImages(images) {
		const list = Array.isArray(images) ? images.filter((im) => im?.type === "image") : [];
		const out = [], missing = [];
		for (const part of list) {
			if (typeof part.data === "string" && part.data) { out.push({ type: "image", mimeType: part.mimeType || "image/png", data: part.data }); continue; }
			// a hash-shaped string only (grok pre-restart review 2026-10-31): the store also validates, but a
			// user-supplied part must never reach a filesystem lookup at all — "missing" is the honest answer
			const hit = isMediaHash(part.hash) ? this.media.get(part.hash) : null;
			if (!hit?.bytes) { missing.push(part.hash || "?"); continue; }
			out.push({ type: "image", mimeType: part.mimeType || hit.mimeType || "image/png", data: Buffer.from(hit.bytes).toString("base64") });
		}
		return { images: out, missing };
	}

	/** One egress FRAME (state or agent-event) with every inline image replaced by its hash. */
	redactFrame(msg) {
		if (!msg || typeof msg !== "object") return msg;
		const out = { ...msg };
		let changed = false;

		const sessionId = msg.sessionId || null;
		if (Array.isArray(msg.messages)) {
			const messages = this.redactMessages(msg.messages, sessionId);
			// the in-flight snapshot is its own message object → the same per-message cache applies
			const streaming = msg.streamingMessage ? this.redactMessages([msg.streamingMessage], sessionId)[0] : msg.streamingMessage;
			if (messages !== msg.messages) { out.messages = messages; changed = true; }
			if (streaming !== msg.streamingMessage) { out.streamingMessage = streaming ?? null; changed = true; }
		}

		// A pending STEER holds its images exactly as the client sent them, and it rides on STATE frames:
		// redact those too, or every state/steering frame re-sends the full base64
		// (review report.md L2, 2026-10-27).
		const pendingImages = msg.pendingPrompt?.images;
		const redactedImages = this.redactPromptImages(pendingImages, sessionId);
		if (redactedImages !== pendingImages) { out.pendingPrompt = { ...msg.pendingPrompt, images: redactedImages }; changed = true; }

		const event = msg.event;
		if (event?.message && Array.isArray(event.message.content)) {
			const message = this.redactMessages([event.message], sessionId)[0];
			if (message !== event.message) { out.event = { ...event, message }; changed = true; }
		}

		return changed ? out : msg;
	}

	/** Redact a bare ImageContent[] (the shape `pendingPrompt.images` uses). */
	redactPromptImages(images, sessionId = null) {
		if (!Array.isArray(images) || !images.length) return images;
		const wrapped = images.map((im) => ({ role: "user", content: [im] }));
		// the session id selects the retention: without it a "browser" session would write the
		// pending-steer bytes to disk (grok review 2026-10-28)
		const out = this.redactMessages(wrapped, sessionId);
		return out === wrapped ? images : out.map((m) => m.content[0]);
	}

	/** The bytes behind a hash (for GET /api/agent/session/:id/media/:hash). */
	getMedia(hash) {
		return this.media.get(hash);
	}

	/**
	 * The in-flight assistant snapshot of a session, if any — the reducer SEEDS itself with it, because
	 * attach/GET deliver it in full and a fresh reducer starting at 0 would truncate the client
	 * backwards (grok review 2026-10-25, blocker 3).
	 */
	streamingSnapshot(sessionId) {
		return this.sessions.get(sessionId)?.agent?.state?.streamingMessage ?? null;
	}

	/**
	 * Store a client-encoded image (POST …/media) and return its content address.
	 * `persist: false` = the "browser keeps its images" retention mode: memory only.
	 */
	putMedia(bytes, mimeType = "application/octet-stream", { persist = true } = {}) {
		const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
		if (!buf.length) return null;
		const hash = crypto.createHash("sha256").update(buf).digest("hex");
		const entry = this.media.put(hash, buf, mimeType, { persist });
		return { hash, bytes: buf.length, persisted: !!entry?.persisted };
	}

	/** The title belongs to the session, not to whichever tail a client loaded.
	 *  Legacy mirrors without a usable title derive it once from the FULL transcript. */
	_sessionTitle(sessionId) {
		const entry = this.sessions.get(sessionId);
		if (!entry) return null;
		const titleIsBad = !entry.title || entry.title === "Session" || entry.title === "Fork" || /^## Conversation summary \(auto-compacted\)/.test(entry.title);
		if (titleIsBad && entry.agent.state.messages.some((m) => m.role === "user")) this._buildMetadata(sessionId);
		return entry.title || null;
	}

	getState(sessionId) {
		const entry = this.sessions.get(sessionId);
		if (!entry) {
			const model = this._defaultModel();
			return { exists: false, title: null, messages: [], model, thinkingLevel: "high", isStreaming: false, streamingMessage: null, pendingToolCalls: [] };
		}
		const state = entry.agent.state;
		const payload = {
			exists: true,
			title: this._sessionTitle(sessionId),
			messages: this.redactMessages(state.messages),
			model: state.model,
			thinkingLevel: state.thinkingLevel,
			isStreaming: state.isStreaming,
			// tail-first cache: rewrite generation + seq floor (client IDB invalidation)
			rewriteSeq: entry.rewriteSeq || 0,
			rewrittenFrom: entry.rewrittenFrom || 0,
			// the in-flight snapshot can hold images too (a user message with photos while it streams)
			streamingMessage: state.streamingMessage ? this.redactMessages([state.streamingMessage])[0] : null,
			pendingToolCalls: state.pendingToolCalls instanceof Set ? [...state.pendingToolCalls] : [],
			compacting: !!entry.compacting, // all devices show the progress banner
			pendingPrompt: entry.pendingPrompt ?? null,
		};
		return payload;
	}

	/** Full-state frame to all attached clients: fork/rewrite mutate the transcript
	 *  OUTSIDE the normal event stream, so clients must resynchronize wholesale
	 *  (the client's "state" handler replaces state.messages verbatim). Buffered
	 *  during attach snapshot builds like agent events. Bumps the shared seq —
	 *  every emission advances the one monotonic space (commit review). */
	broadcastState(sessionId) {
		const entry = this.sessions.get(sessionId);
		if (!entry) return;
		entry.seq += 1;
		const payload = { type: "state", sessionId, ...this.getState(sessionId) };
		if (entry.buffer) entry.buffer.push(payload);
		else this.broadcast(sessionId, payload);
	}

	/** Shared hydration for fork/rewrite: returns the live entry, hydrating from
	 *  the store when the hub has no entry (restart) or an EMPTY one (attach
	 *  created the Agent before the snapshot applied — getSession ignores init
	 *  messages for existing entries, so fill it in place here, normalized). */
	async _ensureEntry(sessionId) {
		let entry = this.sessions.get(sessionId);
		if (entry?.hydrated) return entry;
		if (this.loadMessages) {
			try {
				const stored = await this.loadMessages(sessionId);
				if (stored?.messages?.length) {
					if (!entry) {
						entry = this.getSession(sessionId, {
							modelId: stored.metadata?.modelId,
							thinkingLevel: stored.metadata?.thinkingLevel,
							title: stored.metadata?.title,
							messages: stored.messages,
						});
						if (stored.metadata?.imageRetention) entry.retention = stored.metadata.imageRetention; // sticky across restarts
						if (stored.metadata?.peers?.length) entry.peerJournal = stored.metadata.peers;
						if (stored.metadata?.kind === "peer") { entry.kind = "peer"; entry.parentSession = stored.metadata.parentSession || null; entry.peerRole = stored.metadata.peerRole || null; }
						this._reconcilePeers(sessionId);
					} else if (entry.agent.state.messages.filter((m) => m.role !== "system").length === 0) {
						// An entry with NO real messages is safe to fill — that is the
						// poisoned case (created by an attach/prompt that raced the store).
						// One with messages is a LIVE transcript: never overwrite it.
						entry.agent.state.messages = normalizeRestoredMessages(hydrateImageData(stored.messages, this.media));
						const gone = missingImageHashes(entry.agent.state.messages);
						if (gone.length) console.warn(`[agent-hub] ${sessionId.slice(0, 8)}: ${gone.length} image(s) have no bytes on the server (browser retention or media GC) — the owning device must re-attach them`);
						entry.hydrated = true;
						if (stored.metadata?.modelId) { const m = this._getModel(stored.metadata.modelId); if (m) entry.agent.state.model = m; }
						if (stored.metadata?.thinkingLevel) {
							entry.agent.state.thinkingLevel = clampThinkingLevelForModel(entry.agent.state.model, stored.metadata.thinkingLevel);
							entry.thinkingLevel = entry.agent.state.thinkingLevel;
						}
						if (stored.metadata?.title) entry.title = stored.metadata.title;
						// the sticky retention travels with the session, or an eviction would put the next write
						// back on disk (grok review 2026-10-28, I3)
						if (stored.metadata?.imageRetention) entry.retention = stored.metadata.imageRetention;
						if (stored.metadata?.peers?.length) entry.peerJournal = stored.metadata.peers;
						if (stored.metadata?.kind === "peer") { entry.kind = "peer"; entry.parentSession = stored.metadata.parentSession || null; entry.peerRole = stored.metadata.peerRole || null; }
						this._reconcilePeers(sessionId);
					} else {
						entry.hydrated = true; // live transcript wins; nothing to load
					}
				} else {
					// the store has nothing (a genuinely new session): create it if needed and
					// mark it, so every later attach does not re-query the store for nothing
					entry = this.getSession(sessionId);
					entry.hydrated = true;
				}
			} catch { /* store miss → leave the flag alone so a later call retries */ }
		} else if (entry) {
			entry.hydrated = true;
		}
		return entry;
	}

	/** Rewrite-generation tracking (tail-first client cache, 2026-10-24): bumped
	 *  on EVERY transcript rewrite (edit/restore/retry-drop/compact). rewrittenFrom
	 *  = the seq where the rewrite started — the client may keep cached chunks
	 *  strictly below it (monotonic min: a later EARLIER rewrite shrinks it; a
	 *  later LATER one keeps the smaller — conservative and safe). */
	_bumpRewrite(entry, from) {
		entry.rewriteSeq = (entry.rewriteSeq || 0) + 1;
		entry.rewrittenFrom = Math.min(entry.rewrittenFrom ?? from, from);
		return { rewriteSeq: entry.rewriteSeq, rewrittenFrom: entry.rewrittenFrom };
	}

	/** Range slice of the CURRENT transcript — the authority for the client's
	 *  tail-first cache (the live entry IS the truth; the mirror may lag). Seqs
	 *  are 0-based message indices; the returned window may be shorter than
	 *  requested (clamped to [0, messageCount)). */
	getRange(sessionId, { fromSeq = 0, toSeq = Infinity } = {}) {
		const entry = this.sessions.get(sessionId);
		if (!entry) return null;
		const msgs = entry.agent.state.messages;
		const count = msgs.length;
		const from = Math.max(0, Math.min(Number(fromSeq) || 0, count));
		const toRaw = Number(toSeq);
		const to = Math.max(from, Math.min(!toRaw || toRaw === Infinity ? count : Math.floor(toRaw), count));
		return {
			sessionId,
			fromSeq: from,
			toSeq: to,
			messageCount: count,
			rewriteSeq: entry.rewriteSeq || 0,
			rewrittenFrom: entry.rewrittenFrom || 0,
			messages: msgs.slice(from, to),
		};
	}

	/** Mirror metadata builder (shared by _writeSession and empty forks). */
	_buildMetadata(sessionId) {
		const entry = this.sessions.get(sessionId);
		const state = entry.agent.state;
		const now = new Date().toISOString();
		const firstUser = state.messages.find((m) => m.role === "user" && !m.isCompactionSummary);
		let title = firstUser ? extractPreviewText(firstUser.content) || "Session" : (entry.forkedFrom ? "Fork" : "Session");
		// STICKY TITLE (user report 2026-10-23): compaction makes the summary the
		// first user message — the old re-derive-every-persist logic renamed the
		// session to "## Conversation summary (auto-compacted)". Once a real title
		// exists it never changes; only fresh entries (no title yet) derive one,
		// and they skip isCompactionSummary messages when doing so.
		// HEAL: a title that IS a summary heading is a pre-sticky artifact — treat
		// it as no title so the next persist re-derives a real one (fixes sessions
		// already renamed by the old logic, e.g. 656aacb0).
		const titleIsBad = !entry.title || entry.title === "Session" || entry.title === "Fork" || /^## Conversation summary \(auto-compacted\)/.test(entry.title);
		if (!titleIsBad) title = entry.title;
		entry.title = title; // STICKY: remember it so later persists never re-derive (entry.title was never stored before → sticky never engaged)
		const metadata = {
			id: sessionId,
			version: 1, // mirror format: linear messages (pi's tree format is v3 — see docs/session-format.md)
			title,
			modelId: state.model?.id ?? "",
			thinkingLevel: state.thinkingLevel,
			createdAt: entry.createdAt || now,
			lastModified: now,
			messageCount: state.messages.length,
		};
		if (entry.forkedFrom) metadata.forkedFrom = entry.forkedFrom; // lineage (pi header: parentSession)
		// PEER IDENTITY ON THE WIRE (D10/C17): `kind` keeps subagent sessions out of the main list, the
		// sync broadcasts and the IDB cache; the parent link is what the peer panel navigates by.
		if (entry.kind === "peer") metadata.kind = "peer"; // only peers carry it (reader-side default is "user")
		if (entry.parentSession) metadata.parentSession = entry.parentSession;
		if (entry.peerRole) metadata.peerRole = entry.peerRole;
		// the child journal rides in the parent's header, so STATUS survives a restart (D11/C18)
		if (entry.peerJournal?.length) metadata.peers = entry.peerJournal;
		// tail-first cache: the client's IDB chunks are keyed on this generation
		metadata.rewriteSeq = entry.rewriteSeq || 0;
		metadata.rewrittenFrom = entry.rewrittenFrom ?? Number.MAX_SAFE_INTEGER;
		// RETENTION belongs to the session, not to the process (grok review 2026-10-28, I3): without this
		// the sticky "browser keeps my images" choice died with the entry and the next write hit the disk.
		// Only written when it differs from the default, so ordinary headers stay unchanged.
		if (entry.retention && entry.retention !== "server") metadata.imageRetention = entry.retention;
		if (!entry.createdAt) entry.createdAt = now;
		return metadata;
	}

	/** FORK (llama.cpp webui parity — forkConversation): clone messages[0..keepCount)
	 *  into a NEW session and persist it (awaited — the store is authoritative
	 *  before the reply reaches the navigating client); the original is untouched.
	 *  Usage fields travel with the copied messages (FULL JSON deep copy — a
	 *  shallow {...m} would alias usage/cost between source and fork), so the
	 *  fork's UsageBar totals show the INHERITED spend — correct: those tokens
	 *  were spent. keepCount 0 is allowed (empty branch off the root prompt —
	 *  the ✎-on-first-message flow); it persists a header-only mirror because
	 *  _writeSession skips user-less sessions. */
	async forkSession(sessionId, keepCount) {
		const entry = await this._ensureEntry(sessionId);
		if (!entry) throw new Error("no live session");
		if (entry.compacting) throw new Error("compaction in progress");
		if (entry.agent.state.isStreaming) throw new Error("cannot fork while a run is streaming — stop it first");
		const msgs = entry.agent.state.messages;
		const n = Math.max(0, Math.min(Math.floor(Number(keepCount)) || 0, msgs.length));
		const messages = n > 0 ? JSON.parse(JSON.stringify(msgs.slice(0, n))) : [];
		const newId = crypto.randomUUID();
		const forked = this.getSession(newId, {
			modelId: entry.agent.state.model?.id,
			thinkingLevel: entry.agent.state.thinkingLevel,
			messages,
		});
		forked.forkedFrom = sessionId; // lineage in the JSONL header (pi's parentSession)
		// DISTINGUISHABLE TITLE (user report 2026-10-23): the fork used to inherit
		// the identical derived title — two same-named sessions in the sidebar and
		// the user "couldn't find the original". The fork gets the source title +
		// " ⑂" (stripped of a previous suffix on re-forks).
		const baseTitle = String(entry.title || "").replace(/ ⑂$/, "");
		if (baseTitle && baseTitle !== "Session" && baseTitle !== "Fork") forked.title = baseTitle + " ⑂";
		if (n === 0) await this.persist(newId, JSON.stringify(this._buildMetadata(newId)) + "\n");
		else await this.persistSession(newId, true);
		return { ok: true, newSessionId: newId, copied: n, title: forked.title || this._buildMetadata(newId).title };
	}

	/** REWRITE (linear-model message edit): truncate the transcript to
	 *  messages[0..keepCount) IN PLACE — the caller re-prompts with the edited
	 *  text. Idle only (Stop first). The client's UsageBar is message-derived, so
	 *  token totals and the context estimate shrink automatically; a forced
	 *  await-ed persist refreshes the mirror + session list. Queued steering is
	 *  dropped (a truncation invalidates it) and other devices resynchronize via
	 *  broadcastState. mutateEpoch invalidates prompts queued behind the
	 *  promptLock before the rewrite (commit review: the lock waiter captured its
	 *  text pre-truncate and would append stale turns). */
	async rewriteSession(sessionId, keepCount) {
		const entry = await this._ensureEntry(sessionId);
		if (!entry) throw new Error("no live session");
		if (entry.compacting) throw new Error("compaction in progress");
		if (entry.agent.state.isStreaming) throw new Error("cannot rewrite while a run is streaming — stop it first");
		const msgs = entry.agent.state.messages;
		const n = Math.max(0, Math.min(Math.floor(Number(keepCount)) || 0, msgs.length));
		// VERSION DELTA (user design: "save delta jsonl with some id"): park the
		// removed tail — turn number + first removed id + simple meta — in the
		// per-session versions sidecar. Restore swaps it back (lossless). This
		// replaces the gzip pre-rewrite backup (kept for compaction only).
		let version = null;
		if (n < msgs.length && this.versions) {
			try {
				version = await this.versions.append(sessionId, {
					turn: n,
					firstId: msgs[n]?.id || null,
					count: msgs.length - n,
					reason: "edit",
					messages: JSON.parse(JSON.stringify(msgs.slice(n))),
				});
			} catch { /* best-effort — the edit proceeds without a version */ }
		}
		entry.agent.state.messages = msgs.slice(0, n);
		this._bumpRewrite(entry, n); // tail-first cache: chunks below n survive
		entry.mutateEpoch = (entry.mutateEpoch || 0) + 1;
		entry.pendingPrompt = null;
		entry.pendingPromptMessage = null;
		entry.followUpCount = 0;
		entry.runtime.pendingPrompts = 0;
		this.emitRuntime(sessionId);
		this.emitSteering(sessionId);
		await this.persistSession(sessionId, true);
		this.broadcastState(sessionId);
		return { ok: true, kept: n, version };
	}

	/** VERSIONS: meta list of the session's saved deltas (no message bodies). */
	async listVersions(sessionId) {
		if (!this.versions) return [];
		return await this.versions.list(sessionId);
	}

	/** INLINE EDIT commit (llama.cpp-webui parity, user design 2026-10-23):
	 *  save a DIFFERENT text for messages[index]. The old tail (prompt +
	 *  responses) is parked as a version delta, the transcript is truncated to
		*  the prefix, and the edited text goes through the NORMAL prompt path (lock,
	 *  steer conversion, usage) — the response regenerates automatically.
		*  Identical text = no-op (a version is made only when a different message
		*  is saved). The ✎ click itself is pure UI — nothing reaches the server
		*  until this commit. */
	async editCommit(sessionId, index, text) {
		const entry = await this._ensureEntry(sessionId);
		if (!entry) throw new Error("no live session");
		if (entry.compacting) throw new Error("compaction in progress");
		if (entry.agent.state.isStreaming) throw new Error("cannot edit while a run is streaming — stop it first");
		const msgs = entry.agent.state.messages;
		const i = Math.max(0, Math.min(Math.floor(Number(index)) || 0, msgs.length - 1));
		if (!msgs[i] || msgs[i].role !== "user") throw new Error("can only edit user messages");
		const contentText = (m) => (typeof m?.content === "string" ? m.content : (m?.content || []).filter((b) => b?.type === "text").map((b) => b.text || "").join("\n"));
		if (String(text).trim() === contentText(msgs[i]).trim()) return { ok: true, noop: true };
		// an edit supersedes any pending auto-retry of the turn it replaces
		this._cancelAutoRetry(entry);
		entry.retryAttempts = 0;
		entry.retryNote = null;
		let version = null;
		if (this.versions) {
			try {
				version = await this.versions.append(sessionId, {
					turn: i,
					firstId: msgs[i]?.id || null,
					count: msgs.length - i,
					reason: "edit",
					messages: JSON.parse(JSON.stringify(msgs.slice(i))),
				});
			} catch { /* best-effort */ }
		}
		entry.agent.state.messages = msgs.slice(0, i);
		this._bumpRewrite(entry, i); // tail-first cache: chunks below i survive
		entry.mutateEpoch = (entry.mutateEpoch || 0) + 1;
		entry.pendingPrompt = null; entry.pendingPromptMessage = null; entry.followUpCount = 0; entry.runtime.pendingPrompts = 0;
		this.emitRuntime(sessionId); this.emitSteering(sessionId);
		await this.persistSession(sessionId, true);
		this.broadcastState(sessionId);
		// DO NOT await the run: hub.prompt() resolves at RUN END (promptLock holds
		// through the whole stream) — awaiting it delayed the edit-committed reply
		// by minutes, the client's await timed out, and the editor stayed open with
		// the region dimmed while the response streamed invisibly (user report:
		// "ui is not updated / had to press send again"). Reply immediately; the
		// streamed response arrives as normal agent events on every device.
		const pr = this.prompt(sessionId, String(text || ""));
		// visible failures (review P3): both the rejection AND the not-accepted
		// result (lock/race/epoch rejection) surface in the server log — the
		// truncated transcript is already visible on every device via the state
		// frame above, so a rejected re-prompt shows as a missing turn, not silence
		pr.then((r) => {
			if (!r?.accepted) console.warn(`[hub] edit-commit prompt NOT accepted for ${sessionId}:`, r?.reason || r);
		}).catch((err) => console.error(`[hub] edit-commit prompt failed for ${sessionId}:`, err?.message || err));
		return { ok: true, version, accepted: true };
	}

	/** RESTORE a version: swap the saved tail back into the active transcript.
	 *  The CURRENT tail from the same cut point is captured FIRST as its own
		*  delta (reason "switch-away") — switching versions is lossless in both
		*  directions. The restored messages REPLACE active[turn..]: prefixes are
		*  shared by construction at capture time; after intervening edits the
		*  splice is still deterministic (clamp turn to the active length). */
	async restoreVersion(sessionId, vid) {
		if (!this.versions) throw new Error("versions not configured");
		const entry = await this._ensureEntry(sessionId);
		if (!entry) throw new Error("no live session");
		if (entry.compacting) throw new Error("compaction in progress");
		if (entry.agent.state.isStreaming) throw new Error("cannot restore a version while a run is streaming — stop it first");
		const rec = await this.versions.get(sessionId, vid);
		if (!rec || !Array.isArray(rec.messages)) throw new Error(`version ${vid} not found`);
		const active = entry.agent.state.messages;
		const base = Math.max(0, Math.min(Number(rec.turn) || 0, active.length));
		// NO-OP restore (user report 2026-10-24): clicking "switch to" on the
		// version that already matches the live tail changed nothing but still
		// bumped the epoch + re-persisted. Detect and return early.
		if (JSON.stringify(active.slice(base)) === JSON.stringify(rec.messages)) return { ok: true, noop: true, restored: vid };
		if (active.length > base) {
			try {
				await this.versions.append(sessionId, {
					turn: base,
					firstId: active[base]?.id || null,
					count: active.length - base,
					reason: `switch-away (restoring v${vid})`,
					messages: JSON.parse(JSON.stringify(active.slice(base))),
				});
			} catch { /* best-effort */ }
		}
		entry.agent.state.messages = [...active.slice(0, base), ...JSON.parse(JSON.stringify(rec.messages))];
		this._bumpRewrite(entry, base); // tail-first cache: chunks below base survive
		entry.mutateEpoch = (entry.mutateEpoch || 0) + 1;
		entry.pendingPrompt = null;
		entry.pendingPromptMessage = null;
		entry.followUpCount = 0;
		entry.runtime.pendingPrompts = 0;
		this.emitRuntime(sessionId);
		this.emitSteering(sessionId);
		await this.persistSession(sessionId, true);
		this.broadcastState(sessionId);
		return { ok: true, restored: vid, count: entry.agent.state.messages.length };
	}

	/** COMPACT (pi /compact parity): summarize older history, replace the span
	 *  with a single flagged summary message, keep the recent tail. Algorithm
	 *  mirrors pi's compaction.md: cut point = walk BACKWARDS accumulating token
	 *  estimates (chars/4) until keepRecentTokens (default 20k); never split an
	 *  assistant toolCall from its toolResult (cut advances past toolResults);
	 *  the span STARTS AFTER any previous compaction summary (iterative folding —
	 *  messages that survived an earlier compaction are folded into the next
	 *  summary). The mirror is linear (pi keeps raw entries in-file; we do not),
	 *  so a pre-compact BACKUP of the mirror is written via backupMirror before
	 *  the replace. Usage note: the summary message carries NO usage — the
	 *  UsageBar totals drop to the kept tail (the summarization call itself is a
	 *  side call, deliberately not billed to the transcript). Guards: idle only,
	 *  one compaction at a time; prompt/steer/fork/rewrite reject while
	 *  entry.compacting is set. */
	async compactSession(sessionId, { keepRecentTokens = 20000, signal } = {}) {
		const entry = await this._ensureEntry(sessionId);
		if (!entry) throw new Error("no live session");
		if (entry.agent.state.isStreaming) throw new Error("cannot compact while a run is streaming — stop it first");
		if (entry.compacting) throw new Error("compaction already in progress");
		if (!this.summarize) throw new Error("no summarizer configured");
		const msgs = entry.agent.state.messages;
		const est = (m) => Math.ceil((typeof m.content === "string" ? m.content : JSON.stringify(m.content)).length / 4);
		let kept = 0, i = msgs.length - 1;
		while (i >= 0 && kept < keepRecentTokens) { kept += est(msgs[i]); i--; }
		let cut = i + 1;
		while (cut < msgs.length && msgs[cut].role === "toolResult") cut++; // never split call/result
		const prevIdx = msgs.findIndex((m) => m.isCompactionSummary);
		const from = prevIdx >= 0 ? prevIdx + 1 : 0;
		if (cut - from < 2) throw new Error("nothing substantial to compact");
		entry.compacting = true;
		this.broadcastState(sessionId); // all devices show the progress banner immediately
		let ok = false;
		try {
			const serialized = serializeConversation(msgs.slice(from, cut));
			const prevText = (m) => (typeof m.content === "string" ? m.content : (m.content || []).filter((b) => b?.type === "text").map((b) => b.text || "").join("\n"));
			const previousSummary = prevIdx >= 0 ? prevText(msgs[prevIdx]) : "";
			let backupPath = null;
			if (this.backupMirror) { try { backupPath = await this.backupMirror(sessionId); } catch { /* best-effort */ } }
			const summary = await this._withLlmSlot(() => this.summarize({ model: entry.agent.state.model, serialized, previousSummary, signal }));
			if (!summary || !String(summary).trim()) throw new Error("summarizer returned empty output");
			const summaryMsg = { role: "user", isCompactionSummary: true, content: [{ type: "text", text: "## Conversation summary (auto-compacted)\n\n" + String(summary).trim() }], timestamp: Date.now() };
			const keptMsgs = msgs.slice(cut).map((m) => { const c = { ...m }; if (Array.isArray(c.content)) c.content = JSON.parse(JSON.stringify(c.content)); return c; });
			entry.agent.state.messages = [summaryMsg, ...keptMsgs];
			entry.mutateEpoch = (entry.mutateEpoch || 0) + 1;
			// tail-first cache (neon part_02 C-10): the summary REPLACES index 0 whenever a summary
			// already existed — the only identity-stable prefix is [0, 0). Bump from 0 so clients
			// never keep a stale previous summary. (The summarized SPAN is `from`..cut — different
			// concept from the cache-invalidation point.)
			this._bumpRewrite(entry, 0);
			entry.pendingPrompt = null; entry.pendingPromptMessage = null; entry.followUpCount = 0; entry.runtime.pendingPrompts = 0;
			this.emitRuntime(sessionId); this.emitSteering(sessionId);
			await this.persistSession(sessionId, true);
			ok = true;
			return { ok: true, summarized: cut - from, kept: msgs.length - cut, summaryChars: String(summary).trim().length, backupPath };
		} finally {
			// clear BEFORE the final broadcast: the success path used to broadcast
			// while entry.compacting was still true, so every device's banner kept
			// ticking forever (no further state frame until the next turn)
			entry.compacting = false;
			this.broadcastState(sessionId); // final frame: new messages + compacting:false (success AND failure)
		}
	}

	/**
	 * FORCED KILL (user report 2026-10-31: "Stop sometimes does not stop, and the button turned into Send,
	 * so I cannot kill it"). `agent.abort()` ASKS; when the run ignores it (a wedged provider or tool
	 * promise) pi keeps streaming and its internal `activeRun` then refuses the next prompt. Muting is not a
	 * kill, and claiming `isStreaming:false` is worse, so this:
	 *   1. drops the event subscription — the abandoned run can never reach the transcript, the UI or the
	 *      persister again;
	 *   2. replaces the Agent with a FRESH one carrying a COPY of the visible transcript (pi's guard lives
	 *      on the old instance), so the session is genuinely usable again;
	 *   3. settles the runtime and tells every client (a `note` frame + `forced: true`).
	 * The abandoned request may still burn tokens at the provider — nothing recalls it — but the user can
	 * stop and act again, which is what Kill has to mean.
	 */
	_forceKill(sessionId, why = "the run did not confirm the stop") {
		const entry = this.sessions.get(sessionId);
		if (!entry) return false;
		// (neon part_01 S-01) the id reaches the store via _writeSession — same gate as getSession
		if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return false;
		if (entry.runtime?.status !== "running" && !entry.agent.state.isStreaming) return false;
		const dead = entry.agent;
		try { entry.unsub?.(); } catch { /* already detached */ }
		try { dead.abort(); } catch { /* already dead */ }
		try { dead.clearAllQueues?.(); } catch { /* older core */ }
		const messages = [...(dead.state.messages || [])]; // a COPY: the abandoned run must not append into it
		entry.agent = this._makeAgent({
			model: dead.state.model,
			thinkingLevel: dead.state.thinkingLevel,
			systemPrompt: dead.state.systemPrompt,
			tools: dead.state.tools || [],
			messages,
			streamFn: entry.streamFn || null, // ARENA peers must stay on the arena backend after a kill
		});
		entry.unsub = this._bindAgent(entry, sessionId);
		entry.pendingPrompt = null;
		entry.pendingPromptMessage = null;
		entry.followUpCount = 0;
		// THE LOCK TOO (found by tests/force-kill.test.mjs K8): the wedged prompt never resolved, so it held
		// `entry.promptLock` forever and every later prompt queued behind it — the session was idle but
		// unusable, which is the user's "I cannot kill it" in another shape. Drop the chain and bump the
		// epoch so prompts that were ALREADY waiting for the old run are refused as stale instead of being
		// replayed against the fresh agent.
		entry.promptLock = null;
		entry.mutateEpoch = (entry.mutateEpoch || 0) + 1;
		entry.retryAttempts = 0;
		entry.retryNote = null;
		entry.runtime = { status: "idle", startedAt: null, turn: 0, currentTool: null, lastText: "stopped (forced)", pendingPrompts: 0, forced: true };
		entry.forcedKillAt = Date.now();
		console.warn(`[hub] FORCE-KILLED ${sessionId.slice(0, 8)}: ${why} — the wedged run is detached, the session is usable again`);
		try { this.broadcast(sessionId, { type: "note", note: `stop forced (${why}) — the run was detached; you can send again` }); } catch { /* no sockets */ }
		this.emitRuntime(sessionId);
		this.emitSteering(sessionId);
		this.broadcastState(sessionId);
		this.persistSession(sessionId, true);
		return true;
	}

	/** Runtime for an existing entry — idle included, seq-stamped (the client's
	 *  stale-frame guard needs seq even on terminal idle deltas). null = the hub
	 *  has no entry. Other devices' discovery uses the non-idle subset.
	 *
	 *  ZOMBIE SELF-HEAL (2026-10-23 LFP incident): a run can die WITHOUT agent_end
	 *  (tool promise wedged + abort — pi's flag flips but no terminal event),
	 *  leaving runtime.status="running" forever; the alive list then showed 23
	 *  ghost sessions, some days old, and Kill (abort) could not clear them
	 *  ("cannot be killed even after server restarting"). Runtime is DERIVED
	 *  liveness: if pi says not streaming, "running" is a lie — settle it. */
	getRuntime(sessionId) {
		const entry = this.sessions.get(sessionId);
		if (!entry) return null;
		if (entry.runtime?.status === "running" && !entry.agent.state.isStreaming && !entry.promptLock
			&& Date.now() - (entry.lastEventAt || entry.runtime.startedAt || 0) > 15_000) {
			// (neon fix-diff review 2026-12-2x) promptLock is held for the WHOLE run (queued or
			// executing) — a live multi-turn run sitting in a LONG tool call must never be force-idled
			// here (that was the "thinking stopped unexpectedly" symptom). Only true zombies — nothing
			// holds the lock — are settled. The post-Stop wedged run is handled by the abort backstop.
			// staleness floor (grok Q1 2026-10-23): pi's isStreaming legitimately dips
			// false between the LLM calls of a MULTI-TURN run while runtime correctly
			// stays "running" (agent_end only fires at run end) — without the floor a
			// list read in that gap would force-idle a LIVE run. Only a run QUIESCENT
			// for 15s+ with the flag down is a zombie.
			// settle to the TRUTHFUL terminal state (an errored run stays "error" —
			// the alive dialog refuses Kill on error rows and colors them red)
			const lastA = [...entry.agent.state.messages].reverse().find((m) => m.role === "assistant");
			// errorMessage OR stopReason: the peer path already treats a bare errorMessage as a
			// failure — the main path must too, or a provider error without stopReason "error"
			// would never schedule an auto-retry (2026-12-06).
			const failed = lastA?.stopReason === "error" || !!lastA?.errorMessage;
			entry.runtime = { status: failed ? "error" : "idle", startedAt: null, turn: 0, currentTool: null, lastText: null, pendingPrompts: entry.pendingPrompt ? 1 : 0 };
			try { this.emitRuntime(sessionId); } catch { /* sink must not break reads */ }
			console.log(`[hub] runtime zombie settled: ${sessionId} (last stop=${lastA?.stopReason || "none"} — no agent_end ever fired)`);
		}
		return { ...entry.runtime, sessionId, seq: entry.seq, ...this._retryRuntimeView(entry) };
	}

	/** The retry slice of the runtime frame (auto-retry UI 2026-10-24): pending
	 *  countdown (server-driven, client ticks from retryAt) or the give-up note.
	 *  Absent otherwise — presence is the signal, no boolean soup. */
	_retryRuntimeView(entry) {
		if (entry.retryPending) {
			const p = entry.retryPending;
			return { retry: { state: "scheduled", attempt: p.attempt, attempts: p.attempts, retryAt: p.retryAt, delayMs: p.delayMs, epoch: p.epoch } };
		}
		if (entry.retryGivenUp && entry.retryNote) return { retry: { state: "given-up", note: entry.retryNote } };
		return {};
	}

	/** Authoritative force-settle: used by abort()/Kill — the terminal event may
	 *  never come (wedged tool promise). Flips the runtime to idle + emits it so
	 *  every device's alive row clears, and defensively clears pi's streaming
	 *  flag (the phantom-streaming guard from a16f0b9, moved here per review). */
	_settleRuntime(sessionId, entry, { lastText = null } = {}) {
		if (entry.agent.state.isStreaming) entry.agent.state.isStreaming = false;
		const lastA = [...entry.agent.state.messages].reverse().find((m) => m.role === "assistant");
		// match the peer path: errorMessage alone marks a failed run (2026-12-06)
		const failed = lastA?.stopReason === "error" || !!lastA?.errorMessage;
		entry.runtime = { status: failed ? "error" : "idle", startedAt: null, turn: 0, currentTool: null, lastText, pendingPrompts: entry.pendingPrompt ? 1 : 0 };
		this.emitRuntime(sessionId);
		// the caller (agent_end) still needs these for the retry policy — one scan, one place
		return { lastA, failed };
	}

	/** Steering pending-state delta: broadcast to all attached /ws/agent clients
	 *  (and buffered during attach snapshot builds, same as agent events). The
	 *  pending payload is also part of every state snapshot, so a missed frame
	 *  self-heals on the next attach. */
	emitSteering(sessionId) {
		const entry = this.sessions.get(sessionId);
		if (!entry) return;
		const payload = { type: "steering", sessionId, pending: entry.pendingPrompt ?? null };
		if (entry.buffer) entry.buffer.push(payload);
		else this.broadcast(sessionId, payload);
	}

	/** Cancel a pending steering message (✕ in the UI): clear pi's steering queue
	 *  AND the entry tracking, then tell every device. "Edit" = cancel here + the
	 *  client prefills its composer with the pending text it already has. Returns
	 *  false when nothing was pending (or the session isn't live). */
	cancelSteering(sessionId) {
		const entry = this.sessions.get(sessionId);
		if (!entry || !entry.pendingPrompt) return false;
		try { entry.agent.clearSteeringQueue(); } catch { /* already drained */ }
		entry.pendingPromptMessage = null;
		entry.pendingPrompt = null;
		entry.followUpCount = 0;
		entry.runtime.pendingPrompts = 0;
		this.emitRuntime(sessionId);
		this.emitSteering(sessionId);
		return true;
	}

	/** Sink for runtime deltas: the server wires this to a {type:"runtime"} frame
	 *  on /ws/sync. Boundaries emit immediately; lastText previews ≤1/2s. Every
	 *  emission advances the SHARED entry.seq (2026-10-21 commit review P2: runtime-
	 *  only deltas — attach/detach client counts, queued prompts, the preview timer —
	 *  previously reused the last agent-event seq, and the client's stale-frame guard
	 *  `rt.seq <= cur.seq` dropped them, leaving the runtime UI stale. Agent-event seq
	 *  is consumed nowhere else client-side, so one monotonic space is safe: gaps are
	 *  fine, strictly-forward per emission is what the guard needs. Never bump from
	 *  getRuntime — the counter moves ONLY on emit so REST snapshots and WS frames
	 *  share one ordering. */
	emitRuntime(sessionId) {
		if (!this.onRuntimeChange) return;
		const entry = this.sessions.get(sessionId);
		if (!entry) return;
		entry.seq += 1;
		try { this.onRuntimeChange(sessionId, this.getRuntime(sessionId)); } catch { /* the sink must never break a run */ }
	}

	/** Delete-side hook: a session deleted from any device must not resurrect via
	 *  a later persist — abort a live run, drop the entry + subscribers, and
	 *  tombstone persists for this id (cleared if the id is explicitly re-opened). */
	discard(sessionId) {
		const entry = this.sessions.get(sessionId);
		this.discarded.add(sessionId);
		if (!entry) return;
		// (neon part_01 C-01 + R-03) detach FIRST: a late event from a dying agent must not mutate
		// an entry being removed (or a same-id session recreated later)
		try { entry.unsub?.(); } catch { /* already detached */ }
		this._cancelAutoRetry(entry);
		try { if (entry.agent.state.isStreaming) entry.agent.abort(); } catch { /* already dead */ }
		if (entry.previewTimer) { clearTimeout(entry.previewTimer); entry.previewTimer = null; }
		this.sessions.delete(sessionId);
		this.subscribers.delete(sessionId);
		this.mediaRetention.delete(sessionId); // no session → no retention votes to keep
		this._peerEmitAt?.delete(sessionId);   // …and no peer-emit rate stamp either
		// idle delta with a MAX seq — passes the client's stale-frame guard so the
		// runtime entry is removed everywhere immediately
		try { this.onRuntimeChange?.(sessionId, { sessionId, status: "idle", seq: Number.MAX_SAFE_INTEGER }); } catch { /* ignore */ }
	}

	/** Shutdown hook (SIGINT/SIGTERM/stdin-close): abort live runs (agent_end
	 *  fires → clean stopReason "aborted"), clear preview timers, and flush EVERY
	 *  session through the worker immediately (empty/model-only sessions are
	 *  skipped by _writeSession). server.mjs drains the pending store ops before
	 *  process exit, so no turn is lost. Returns the number of hub sessions. */
	shutdown() {
		let n = 0;
		for (const [id, entry] of this.sessions) {
			n++;
			if (entry.previewTimer) { clearTimeout(entry.previewTimer); entry.previewTimer = null; }
			this._cancelAutoRetry(entry);
			if (entry.agent.state.isStreaming) {
				try { entry.agent.abort(); } catch { /* already dead */ }
			}
			try { this.persistSession(id, true); } catch { /* best effort */ }
		}
		return n;
	}

	/** Evict idle agents: not streaming, no clients attached, idle > 30min.
	 *  Flush-before-evict (force-write any pending debounce). */
	evict() {
		const now = Date.now();
		for (const [id, entry] of this.sessions) {
			// (neon part_02 R-01) evict only TRUE zombies: no clients, no run (lock), no compact, no
			// in-flight hydration, no pending retry — evicting those would lose live state
			const held = this.subscribers.get(id)?.size > 0 || entry.compacting || entry.promptLock
				|| entry.hydrated === false || entry.pendingPrompt || entry.retryTimer || entry.retryPending;
			if (entry.agent.state.isStreaming || held) continue;
			if (now - entry.lastActivity > IDLE_EVICT_MS) {
				void this._writeSession(id)?.catch?.((err) => console.error("[hub] evict-flush failed:", err?.message || err)); // force-flush pending debounce
				try { entry.unsub?.(); } catch { /* already detached */ }
				this.sessions.delete(id);
				this.subscribers.delete(id); // SSE subscribers die with the session
				this.mediaRetention.delete(id); // (the sticky choice went to disk with the session file)
				this._peerEmitAt?.delete(id);
				console.info(`[agent-hub] evicted idle session ${id.slice(0, 8)}`);
			}
		}
		// LRU cap on hot agents
		const active = [...this.sessions.entries()].filter(([id, e]) => !e.agent.state.isStreaming
			&& !(this.subscribers.get(id)?.size > 0) && !e.compacting && !e.promptLock && e.hydrated !== false);
		if (this.sessions.size > HOT_AGENT_CAP + 5) {
			active.sort((a, b) => a[1].lastActivity - b[1].lastActivity);
			const excess = this.sessions.size - HOT_AGENT_CAP;
			for (let i = 0; i < excess && i < active.length; i++) {
				const [id, e] = active[i];
				void this._writeSession(id)?.catch?.((err) => console.error("[hub] evict-flush failed:", err?.message || err));
				try { e.unsub?.(); } catch { /* already detached */ }
				this.sessions.delete(id);
				this.subscribers.delete(id);
				this.mediaRetention.delete(id); // (neon part_02 R-02) the LRU path missed these two
				this._peerEmitAt?.delete(id);
			}
		}
	}

	/** Flush everything (SIGINT/SIGTERM). */
	flushAll() {
		for (const id of this.sessions.keys()) {
			void this._writeSession(id)?.catch?.((err) => console.error(`[hub] flush failed for ${id.slice(0, 8)}:`, err?.message || err));
		}
	}

	has(sessionId) {
		return this.sessions.has(sessionId);
	}
}
