// arena-stream.mjs — arena.ai as a MODEL BACKEND for the ordinary peer path.
//
// Design (user instruction, 2026-10-31: "rather than make new codes, use the same api/codes for subagent,
// both pi/arena"): a peer keeps being ONE thing — a normal session with a role and a pi-agent-core Agent.
// The only difference is the `streamFn` and the model object the Agent is built with. So there is no
// second peer implementation, no parallel transcript, no special-case status/control/journal/caps: the
// arena bridge is just another way to produce assistant text.
//
// What pi-ai's streamFn contract requires (read from dist/providers/faux.js, the reference implementation):
//   createAssistantMessageEventStream() → push `start` (with `partial`) → `text_start` →
//   n `text_delta` → `text_end` → `done` (with the final message) → stream.end(message).
// An abort or a failure pushes `{type:"error", reason:"aborted"|"error", error:<message>}` and ends.
//
// Truthful limitations of this backend, stated once here so no caller has to guess:
//   * the bridge is TEXT IN / TEXT OUT — no tool calls, no images, no usage numbers, no thinking deltas.
//     A peer on arena therefore gets an EMPTY tool list and zero usage; the result says so.
//   * ONE browser tab ⇒ ONE call at a time: every call is serialized behind a single promise chain, and
//     the token stream arrives as a single block (the bridge reads the tab after the answer settles), so
//     there are no incremental deltas to forward. Progress is reported through the peer's `lastText`
//     instead, which is what the strip shows.
//   * the bridge lives outside this repo (default `../arena/chat-api.mjs`, override with
//     PI_WEB_ARENA_BRIDGE); it is imported lazily, and its absence is a clear error — never a boot failure.

import path from "node:path";
import { pathToFileURL } from "node:url";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

/** `arena/<slug>` or `arena:<slug>` selects this backend; anything else is a pi-ai model id. */
export const ARENA_PREFIX = /^arena\s*[:/]\s*(.+)$/i;
export const DEFAULT_BRIDGE = "../arena/chat-api.mjs";
const CDP_HTTP = process.env.PI_WEB_CDP_HTTP || "http://127.0.0.1:9222";

/** What backend does this spec name? Pure: used by the hub, the tool and the tests. */
export function parseModelSpec(spec) {
	const s = String(spec ?? "").trim();
	if (!s) return null;
	const m = ARENA_PREFIX.exec(s);
	if (m) {
		const slug = m[1].trim();
		return slug ? { kind: "arena", slug, spec: `arena/${slug}` } : { kind: "arena", slug: null, router: true, spec: "arena" };
	}
	// bare `arena` (no slug) means "let arena route it" — the same default the bridge uses when no model is
	// named (its "Max" router). It must NOT fall through to the pi branch, and it must not be a typo error
	// either: a role can legitimately say `model: arena`.
	if (/^arena\s*[:/]?\s*$/i.test(s)) return { kind: "arena", slug: null, router: true, spec: "arena" };
	return { kind: "pi", id: s, spec: s };
}

/** The model object a peer gets: enough for pi-agent-core, the UsageBar and the session header. */
export function arenaModel(slug) {
	return {
		id: `arena/${slug}`,
		name: `arena · ${slug}`,
		provider: "arena",
		api: "arena-bridge",
		reasoning: false,
		input: ["text"],
		discovered: true,
	};
}

/** The limitation, stated IN the prompt (not only in the tool description the model may never read). */
export const ARENA_PEER_NOTE =
	"you are running through a browser bridge, not a coding agent: you have NO tools, you cannot read files " +
	"or run commands, and you can only answer in text. If the task needs files or commands, name the ones the " +
	"parent should run instead of pretending you already did.";

const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** Flatten a pi-ai Context into the single prompt the arena tab can be given. */
export function flattenContext(context) {
	// every arena prompt carries ARENA_PEER_NOTE: the model cannot discover that it has no tools
	const ctx = context || {};
	const out = [];
	const system = [ctx.systemPrompt, ARENA_PEER_NOTE].filter(Boolean).join("\n\n");
	if (system) out.push(`# System\n${system}`);
	const messages = Array.isArray(ctx.messages) ? ctx.messages : [];
	if (messages.length) {
		out.push("# Conversation");
		for (const m of messages) {
			const role = m?.role || "?";
			const text = typeof m.content === "string"
				? m.content
				: (m.content || []).map((b) => (b?.type === "text" ? b.text : b?.type === "toolCall" ? `[tool call ${b.name}]` : b?.type === "toolResult" || b?.type === "tool_result" ? `[tool result] ${typeof b.content === "string" ? b.content : ""}` : b?.type === "image" ? "[image]" : "")).filter(Boolean).join("\\n");
			if (text) out.push(`${role}: ${text}`);
		}
	}
	return out.join("\\n\\n");
}

/**
 * The bridge: one CDP tab, one call at a time. `chat({slug, message, signal, onUpdate})` never throws —
 * it returns `{status, text, routedModel, error}` — because the streamFn must always be able to end its
 * stream with something a peer can report.
 */
export function createArenaBridge({ bridgePath = null, repoRoot = null, timeoutMs = Number(process.env.PI_WEB_ARENA_TIMEOUT_MS) || 5 * 60 * 1000, log = () => {} } = {}) {
	const resolved = bridgePath || process.env.PI_WEB_ARENA_BRIDGE || (repoRoot ? path.resolve(repoRoot, DEFAULT_BRIDGE) : null);
	let mod;
	let queue = Promise.resolve();
	let inFlight = 0;
	let modelsCache = { at: 0, models: null }; // the arena catalog is a whole tab fetch: cache it

	async function load() {
		if (mod !== undefined) return mod;
		if (!resolved) { mod = null; return null; }
		try { mod = await import(pathToFileURL(resolved).href); log(`[arena] bridge: ${resolved}`); }
		catch (err) { mod = null; log(`[arena] no bridge at ${resolved} (${err?.message || err})`); }
		return mod;
	}

	async function available() {
		if (!(await load())?.chat) return { ok: false, reason: resolved ? `no usable arena bridge at ${resolved}` : "no arena bridge configured (PI_WEB_ARENA_BRIDGE)" };
		try {
			const targets = await (await fetch(`${CDP_HTTP}/json`, { signal: AbortSignal.timeout(2500) })).json();
			const tab = (Array.isArray(targets) ? targets : []).find((t) => t.type === "page" && String(t.url || "").startsWith("https://arena.ai/"));
			return tab ? { ok: true, reason: null } : { ok: false, reason: "no arena.ai tab in the debugged browser — open arena.ai (logged in) to run arena peers" };
		} catch (err) {
			return { ok: false, reason: `no CDP browser at ${CDP_HTTP}: ${String(err?.message || err).slice(0, 120)}` };
		}
	}

	/**
	 * Resolve a human slug ("grok-4.6-high") to the arena model UUID. Needed because the bridge's own
	 * `chat(message, slug)` matches `x.slug`, a field the live catalog NO LONGER HAS (checked against
	 * ws/arena/models.json: entries carry publicName/displayName/name + id) — so its slug path can never
	 * hit and every arena peer would fail with "not found in catalog". We match on the names and hand the
	 * bridge the id it can actually use.
	 */
	async function resolveModelId(slug) {
		const bridge = await load();
		if (!bridge?.listModels) return null;
		if (!slug) return null; // the router path below handles the no-arg case
		if (!modelsCache.models || Date.now() - modelsCache.at > 60_000) {
			try { modelsCache = { at: Date.now(), models: await boundedLookup(() => bridge.listModels()) }; }
			catch { return null; }
		}
		// `arena` / `arena/max` / `arena/router` = the router: resolved by NAME from the live catalog, so a
		// renamed uuid (the bridge hardcodes 019b24bb-…) cannot silently break the default
		const raw = String(slug ?? "").trim().toLowerCase().replace(/\s*\(max\)$/, "");
		const want = raw === "" || raw === "max" || raw === "router" ? "max" : raw;
		const names = (m) => [m.publicName, m.displayName, m.name, m.slug].filter(Boolean).map((v) => String(v).toLowerCase());
		const all = Array.isArray(modelsCache.models) ? modelsCache.models : [];
		const exact = all.find((m) => names(m).includes(want));
		const prefixed = exact || all.find((m) => names(m).some((n) => n.startsWith(want)));
		return prefixed?.id || null;
	}

	/** Suggestions for an unknown slug — the error should teach, not just refuse. */
	async function suggest(slug, limit = 8) {
		const bridge = await load();
		if (!bridge?.listModels) return [];
		if (!modelsCache.models) { try { modelsCache = { at: Date.now(), models: await boundedLookup(() => bridge.listModels()) }; } catch { return []; } }
		const head = String(slug || "").toLowerCase().split(/[-.]/)[0];
		return (modelsCache.models || []).filter((m) => m.userSelectable !== false).map((m) => m.publicName || m.displayName || m.name).filter(Boolean)
			.filter((n) => String(n).toLowerCase().startsWith(head))
			.slice(0, limit);
	}

	async function listNames(limit = 40) {
		const bridge = await load();
		if (!bridge?.listModels) return null;
		try {
			if (!modelsCache.models) modelsCache = { at: Date.now(), models: await boundedLookup(() => bridge.listModels()) };
			return (modelsCache.models || []).filter((m) => m.userSelectable !== false).map((m) => m.publicName || m.displayName || m.name).filter(Boolean).slice(0, limit);
		} catch { return null; }
	}

	const serialize = (fn) => {
		const run = queue.then(fn, fn);
		queue = run.then(() => undefined, () => undefined);
		return run;
	};
	// (astra arena review A-03): listModels lookups share the chat queue with NO timeout — one
	// permanently-pending lookup would poison the queue for every later chat. Bound the WAIT+CALL
	// for these lightweight reads (a stuck call still holds the tab until it settles, same as a
		// timed-out chat — the queue never runs a second call into a busy tab).
	const LOOKUP_TIMEOUT_MS = Math.min(timeoutMs, 30_000);
	// (neon S3): the FIRST boundedLookup raced only the CALL — the timer started INSIDE the
	// serialized task, so (a) the queue wait was unbounded and (b) a timeout threw without
	// awaiting the in-flight call, releasing the queue onto a still-busy tab. Now the race
	// wraps the WHOLE serialize (wait+call bounded), and a timeout holds the tab until the
	// stuck lookup settles — same contract as a timed-out chat.
	const boundedLookup = (call) => {
		let done;
		const outer = new Promise((res, rej) => { done = { ok: res, fail: rej }; });
		const task = serialize(async () => {
			try {
				const real = Promise.resolve().then(call);
				let timer = null;
				const inner = await Promise.race([
					real.then((value) => ({ value }), (error) => ({ error })),
					new Promise((res) => { timer = setTimeout(() => res({ timedOut: true }), LOOKUP_TIMEOUT_MS).unref?.(); }),
				]);
				clearTimeout(timer);
				if (inner.timedOut) {
					done.fail(new Error(`arena lookup exceeded ${Math.round(LOOKUP_TIMEOUT_MS / 1000)}s`));
					await real.catch(() => {}); // hold the tab until the lookup really settles
					return;
				}
				if (inner.error) { done.fail(inner.error); throw inner.error; }
				done.ok(inner.value);
			} catch (err) {
				done.fail(err);
				throw err;
			}
		});
		void task.catch(() => {});
		return outer;
	};

	async function chat({ slug, message, signal = null, onUpdate = () => {} } = {}) {
		// a request cancelled BEFORE it was made never touches the tab (review 2026-10-31)
		if (signal?.aborted) return { status: "aborted", error: "stopped before the arena call was queued", text: "" };
		// the counter goes up BEFORE the lazy import (found by tests/arena-peer.test.mjs Q5): otherwise a
		// caller cannot tell that a call is already queued for the tab while the module is still loading
		const queued = inFlight > 0;
		inFlight += 1;
		try {
			const bridge = await load();
			if (!bridge?.chat) return { status: "error", error: resolved ? `no usable arena bridge at ${resolved}` : "no arena bridge configured", text: "" };
			if (queued) onUpdate({ lastText: "waiting for the arena tab (one call at a time)…" });
			const started = Date.now();
			const modelId = await resolveModelId(slug); // the bridge's slug path is broken; give it the uuid
			const isRouter = !slug || /^(max|router)$/i.test(String(slug).trim());
			// SHARED DISPATCH — defined BEFORE both branches use it (the router branch was a TDZ
			// crash when it referenced the definition below; caught by arena-peer Q1d)
			const dispatchCall = (call) => {
				let settleCaller;
				const callerSettled = new Promise((res) => { settleCaller = res; });
				const task = serialize(async () => {
					try {
						if (signal?.aborted) { settleCaller({ skipped: true }); return; }
						onUpdate({ lastText: queued ? "arena: started" : "arena: typing…" });
						const real = call(); // never cancelled: awaited even after a timeout
						let timer = null;
						const inner = await Promise.race([
							real.then((value) => ({ value }), (error) => ({ error })),
							new Promise((res) => { timer = setTimeout(() => res({ timedOut: true }), timeoutMs).unref?.(); }),
						]);
						clearTimeout(timer);
						if (inner.timedOut) {
							settleCaller({ timedOut: true }); // caller free NOW; the tab stays held until `real` settles
							await real.catch(() => {});
							return;
						}
						settleCaller(inner.error ? { thrown: inner.error } : { value: inner.value });
						if (inner.error) throw inner.error;
						return inner.value;
					} catch (err) {
						// (neon S3): a SYNC throw (onUpdate, call() itself) used to reject `task` without
						// ever settling `callerSettled` — the caller hung FOREVER where the old
						// `await dispatch` code at least rejected into its catch. Settle, then rethrow
						// so the queue's own swallow still sees it.
						settleCaller({ thrown: err });
						throw err;
					}
				});
				void task.catch(() => {}); // the queue already swallows rejections; this keeps the task's copy handled too
				return callerSettled;
			};
			if (!modelId && isRouter) {
				// fall through to the bridge's OWN default (it hardcodes the router uuid) — the documented
				// "no model named" path, which is what arena_chat does
				// (astra arena review A-02): this branch used to bypass the timeout AND every abort
				// re-check — a router request cancelled while queued still fired and its answer came
				// back as a normal "ok". Same dispatch, same guards, only the bridge args differ.
				const out = await dispatchCall(() => bridge.chat(message, undefined));
				if (out?.thrown) throw out.thrown; // (neon S3) the router branch DROPPED rejections — they surfaced as "no text"
				if (out?.timedOut) return { status: "error", error: `arena call exceeded ${Math.round(timeoutMs / 1000)}s (the tab is released only when that answer finishes)`, text: "" };
				if (out?.skipped) return { status: "aborted", error: "stopped before the arena call was dispatched", text: "" };
				if (signal?.aborted) return { status: "aborted", error: "stopped while the arena tab was answering", text: "" };
				const text = String(out?.value?.text || "").trim();
				return { status: text ? "ok" : "error", text, routedModel: out?.value?.routedModel || "Max", convId: out?.value?.convId || null, error: text ? null : "the arena tab returned no text" };
			}
			if (!modelId) {
				const hints = await suggest(slug);
				return { status: "error", error: `arena has no model "${slug}"${hints.length ? ` — did you mean: ${hints.join(", ")}` : " (list the catalog with subagent({action:\"list\"}))"}`, text: "" };
			}
			// THE QUEUE HOLDS THE TAB, NOT THE CALLER (review 2026-10-31). Three rules, one structure:
			//   * an ABORTED request must never be dispatched — checked INSIDE the serialized task, before
			//     `bridge.chat`, or a peer stopped while waiting for the tab would still fire when the queue
			//     cleared (consuming a call the user cancelled);
			//   * a TIMEOUT must not release the queue while the tab is still writing — the bridge cannot be
			//     cancelled, so the task awaits it to completion and only then admits the next peer (the
			//     caller's answer is the timeout, the abandoned result is discarded);
			//   * the timeout covers the CALL, not the QUEUE WAIT: a peer waiting its turn behind another
			//     answer is not late, it is queued — the peer's own wall clock is the bound for that.
			// (astra arena review A-01, P0): the design was right but the implementation conflated the
			// two lifecycles — serialize() returns the SAME promise to the caller and to the queue, and
			// the timeout branch awaited `real` INSIDE that promise, so the caller's "timeout" only
			// arrived after the abandoned call settled. The caller now settles from a dedicated
			// promise the moment the outcome is known; the serialized task keeps holding the queue
			// until the tab is genuinely free. Shared by BOTH paths (A-02).
			const out = await dispatchCall(() => bridge.chat(message, slug, modelId));
			if (out?.thrown) throw out.thrown;
			if (out?.timedOut) return { status: "error", error: `arena call exceeded ${Math.round(timeoutMs / 1000)}s (the tab is released only when that answer finishes)`, text: "" };
			if (out?.skipped) return { status: "aborted", error: "stopped before the arena call was dispatched", text: "" };
			if (signal?.aborted) return { status: "aborted", error: "stopped while the arena tab was answering", text: "" }; // (neon S3) reachable again — skipped no longer shadows the mid-call abort
			const text = String(out?.value?.text || "").trim();
			// (the mid-call abort check moved ABOVE the text read — same discard semantics, one branch)
			return { status: text ? "ok" : "error", text, routedModel: out?.value?.routedModel || null, convId: out?.value?.convId || null, error: text ? null : "the arena tab returned no text", elapsedMs: Date.now() - started };
		} catch (err) {
			const aborted = !!signal?.aborted;
			return { status: aborted ? "aborted" : "error", error: aborted ? "stopped by the user" : String(err?.message || err), text: "" };
		} finally { inFlight -= 1; }
	}

	return { available, chat, listNames, resolveModelId, busy: () => inFlight > 0, bridgePath: resolved, _reset: () => { mod = undefined; queue = Promise.resolve(); inFlight = 0; modelsCache = { at: 0, models: null }; } };
}

/**
 * The streamFn a peer's Agent is built with when its model is `arena/<slug>`. Same signature as
 * `streamSimple`, so NOTHING else in the hub knows the difference.
 */
export function makeArenaStreamFn({ bridge, slug, model = null, log = () => {} }) {
	return (m, context, options = {}) => {
		const stream = createAssistantMessageEventStream();
		const modelObj = model || m || arenaModel(slug);
		const base = {
			role: "assistant",
			content: [],
			api: modelObj.api || "arena-bridge",
			provider: modelObj.provider || "arena",
			model: modelObj.id || `arena/${slug}`,
			usage: ZERO_USAGE,
			stopReason: "pending",
			timestamp: Date.now(),
		};
		const partial = { ...base, content: [] };
		(async () => {
			try {
				stream.push({ type: "start", partial: { ...partial } });
				const prompt = flattenContext(context);
				const out = await bridge.chat({
					slug,
					message: prompt,
					signal: options.signal,
					onUpdate: (patch) => { try { options.onUpdate?.(patch); } catch { /* listener */ } },
				});
				if (out.status !== "ok") {
					const final = { ...base, stopReason: out.status === "aborted" ? "aborted" : "error", errorMessage: out.error || "arena failed" };
					stream.push({ type: "error", reason: final.stopReason, error: final });
					stream.end(final);
					return;
				}
				partial.content = [{ type: "text", text: "" }];
				stream.push({ type: "text_start", contentIndex: 0, partial: { ...partial } });
				// ONE delta: the bridge reads the finished answer (the tab streams to the browser, not to us)
				partial.content[0].text = out.text;
				stream.push({ type: "text_delta", contentIndex: 0, delta: out.text, partial: { ...partial } });
				stream.push({ type: "text_end", contentIndex: 0, content: out.text, partial: { ...partial } });
				const final = { ...base, content: [{ type: "text", text: out.text }], stopReason: "stop" };
				stream.push({ type: "done", reason: "stop", message: final });
				stream.end(final);
			} catch (err) {
				const final = { ...base, stopReason: "error", errorMessage: String(err?.message || err) };
				log(`[arena] stream failed: ${final.errorMessage}`);
				stream.push({ type: "error", reason: "error", error: final });
				stream.end(final);
			}
		})();
		return stream;
	};
}
