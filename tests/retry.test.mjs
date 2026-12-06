// retry.test.mjs — hub retry + auto-retry on provider/network failures
// (user request 2026-10-23: "current retry after 429/network error resends the
// user prompt — it should be retried right before the error: remove the 429/err
// message and retry from the user turn"; "version should be sustained for
// retry/edit by 429/network error"; "add option for auto retry (now 5 attempts with 3/6/9/10/30s waits)").
//
// Hermetic: pi-ai's FAUX provider scripts assistant messages (including
// stopReason "error" + errorMessage, exactly how pi encodes a 429), so no
// network, no keys, no timing flakiness beyond the retry delay.
//
// Coverage:
//   1. manual retry resumes AT THE FAILURE POINT: the error message is dropped,
//      agent.continue() re-issues the model call — the user turn appears exactly
//      once (the old client-side retry appended a SECOND user prompt)
//   2. completed tool calls are NOT re-run (tail = toolResult → continue)
//   3. auto-retry recovers within the attempt budget with no user action
//   4. auto-retry gives up after the cap and says so (runtime note)
//   5. auth/context errors are NOT retried (no quota burn)
//   6. an ✎ edit whose resubmit hit a 429 KEEPS its parked version and continues
//   7. retry refuses when nothing failed (never regenerates a healthy turn)
// pi-ai 1.4.0: the faux provider + generic dispatcher live on the compat subpath
import { registerFauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/compat";
import { AgentHub } from "../agent-hub.mjs";
import { AUTO_RETRY_DEFAULTS, retryWaitMs } from "../lib/retry-policy.mjs";

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
	if (cond) { pass++; console.log(`  ✓ ${name}`); }
	else { fail++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const textOf = (m) => (typeof m?.content === "string" ? m.content : (m?.content || []).filter((b) => b?.type === "text").map((b) => b.text || "").join("\n"));
const RATE_LIMIT = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests — rate limit exceeded" });
const AUTH_ERROR = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 Unauthorized — invalid API key" });
const QUEUE_OVERLOAD = `router policy class "default" queue max_wait_ms limit reached (current=15000, limit=15000)`;
const KIMI_503 = `Error — 503: {"message":"Service temporarily overloaded","type":"Overloaded","code":503}`;
const ok = (text) => fauxAssistantMessage([fauxText(text)]);

function makeHub({ versions, tools, llmConcurrency } = {}) {
	const faux = registerFauxProvider({ api: "faux", provider: "faux", models: [{ id: "faux-1", reasoning: false, input: ["text", "image"] }] });
	const hub = new AgentHub({
		modelsStore: { faux: { name: "faux", models: [faux.getModel("faux-1")] } },
		getAuth: () => ({ faux: { key: "test-key" } }),
		persist: async () => {},
		broadcast: () => {},
		getTools: () => tools || [],
		versions,
		llmConcurrency,
	});
	return { hub, faux };
}
const msgsOf = (hub, id) => hub.sessions.get(id).agent.state.messages;
async function waitFor(fn, ms = 5000) {
	const t0 = Date.now();
	for (;;) {
		let v = false;
		try { v = fn(); } catch { /* not ready */ }
		if (v) return true;
		if (Date.now() - t0 > ms) return false;
		await sleep(20);
	}
}

// --- 1) manual retry resumes at the failure point ---------------------------
{
	const { hub, faux } = makeHub();
	faux.setResponses([RATE_LIMIT(), ok("recovered after retry")]);
	const id = "retrytest0000000000000000000001";
	hub.getSession(id, { messages: [] });
	await hub.prompt(id, "hello");
	let msgs = msgsOf(hub, id);
	check("failed run ends in an error assistant message",
		msgs.length === 2 && msgs[1].role === "assistant" && msgs[1].stopReason === "error",
		JSON.stringify(msgs.map((m) => [m.role, m.stopReason])));
	check("runtime reported the error", hub.sessions.get(id).runtime.status === "error");

	const r = await hub.retry(id);
	msgs = msgsOf(hub, id);
	check("retry resumed with continue() (not a re-send)", r?.ok === true && r.mode === "continue" && r.dropped === 1, JSON.stringify(r));
	check("error message is GONE and the retried answer is in its place",
		msgs.length === 2 && msgs[1].stopReason !== "error" && textOf(msgs[1]).includes("recovered after retry"),
		JSON.stringify(msgs.map((m) => [m.role, m.stopReason, textOf(m).slice(0, 24)])));
	check("user turn appears EXACTLY once (no duplicated prompt)",
		msgs.filter((m) => m.role === "user").length === 1 && textOf(msgs[0]) === "hello");
	check("exactly two model calls (original + retry)", faux.state.callCount === 2, String(faux.state.callCount));
}

// --- 2) a completed tool call is not re-run ---------------------------------
{
	let toolRuns = 0;
	const tool = { name: "countme", description: "test tool", parameters: { type: "object", properties: {} }, execute: async () => { toolRuns++; return "tool output"; } };
	const { hub, faux } = makeHub({ tools: [tool] });
	faux.setResponses([ok("finished after the tool")]);
	const id = "retrytest0000000000000000000002";
	hub.getSession(id, {
		messages: [
			{ role: "user", content: [{ type: "text", text: "run the tool" }], timestamp: 0 },
			{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "countme", arguments: {} }], stopReason: "toolUse", timestamp: 1 },
			{ role: "toolResult", toolCallId: "c1", toolName: "countme", content: [{ type: "text", text: "tool output" }], timestamp: 2 },
			{ role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "429 Too Many Requests — rate limit exceeded", timestamp: 3 },
		],
	});
	const r = await hub.retry(id);
	const msgs = msgsOf(hub, id);
	check("retry after a failed step that FOLLOWED a tool call", r?.ok === true && r.mode === "continue", JSON.stringify(r));
	check("the completed toolResult is preserved (resume before the error)", msgs.some((m) => m.role === "toolResult" && m.toolCallId === "c1"));
	check("the tool was NOT re-executed", toolRuns === 0, `runs=${toolRuns}`);
	check("still one user turn", msgs.filter((m) => m.role === "user").length === 1);
	check("the retried answer landed", textOf(msgs[msgs.length - 1]).includes("finished after the tool"));
}

// --- 3) auto-retry recovers within the budget -------------------------------
{
	const { hub, faux } = makeHub();
	hub.setAutoRetry({ enabled: true, attempts: 3, delayMs: 20 });
	faux.setResponses([RATE_LIMIT(), RATE_LIMIT(), ok("third time lucky")]);
	const id = "retrytest0000000000000000000003";
	hub.getSession(id, { messages: [] });
	await hub.prompt(id, "hi");
	const recovered = await waitFor(() => textOf(msgsOf(hub, id).at(-1)).includes("third time lucky"));
	const msgs = msgsOf(hub, id);
	check("auto-retry recovered with no user action", recovered, JSON.stringify(msgs.map((m) => [m.role, m.stopReason])));
	check("one user turn only", msgs.filter((m) => m.role === "user").length === 1);
	check("three attempts total", faux.state.callCount === 3, String(faux.state.callCount));
	check("runtime is idle after success", hub.sessions.get(id).runtime.status === "idle");
}

// --- 4) auto-retry gives up after the cap -----------------------------------
{
	const { hub, faux } = makeHub();
	hub.setAutoRetry({ enabled: true, attempts: 2, delayMs: 10 });
	faux.setResponses([RATE_LIMIT(), RATE_LIMIT(), RATE_LIMIT(), RATE_LIMIT()]);
	const id = "retrytest0000000000000000000004";
	hub.getSession(id, { messages: [] });
	await hub.prompt(id, "hi");
	await waitFor(() => faux.state.callCount >= 3);
	await sleep(200); // give a (wrong) extra retry time to fire
	check("stopped at the attempt cap (1 + 2)", faux.state.callCount === 3, String(faux.state.callCount));
	check("the hub says it gave up", /gave up/.test(String(hub.sessions.get(id).retryNote || "")), String(hub.sessions.get(id).retryNote));
}

// --- 5) auth / context errors are not auto-retried --------------------------
{
	const { hub, faux } = makeHub();
	hub.setAutoRetry({ enabled: true, attempts: 3, delayMs: 10 });
	faux.setResponses([AUTH_ERROR(), ok("should never run")]);
	const id = "retrytest0000000000000000000005";
	hub.getSession(id, { messages: [] });
	await hub.prompt(id, "hi");
	await sleep(250);
	check("401 is not retried (no quota burn)", faux.state.callCount === 1, String(faux.state.callCount));
	check("classification: 429/network yes, 401/context no",
		hub._isRetryableError({ errorMessage: "429 Too Many Requests" }) === true &&
		hub._isRetryableError({ errorMessage: "fetch failed" }) === true &&
		hub._isRetryableError({ errorMessage: "ECONNRESET" }) === true &&
		hub._isRetryableError({ errorMessage: "503 Service Unavailable" }) === true &&
		hub._isRetryableError({ errorMessage: QUEUE_OVERLOAD }) === true &&
		hub._isRetryableError({ errorMessage: KIMI_503 }) === true &&
		hub._isRetryableError({ errorMessage: "401 Unauthorized" }) === false &&
		hub._isRetryableError({ errorMessage: "maximum context length exceeded" }) === false);
}

// --- 6) an edit whose resubmit 429'd keeps its version ----------------------
{
	const versions = {
		records: [],
		async append(id, rec) { const v = { vid: this.records.length + 1, ...rec }; this.records.push(v); return v; },
		async list() { return this.records.map((r) => ({ vid: r.vid, turn: r.turn, count: r.count, reason: r.reason })); },
		async get(id, vid) { return this.records.find((r) => r.vid === Number(vid)) || null; },
	};
	const { hub, faux } = makeHub({ versions });
	faux.setResponses([RATE_LIMIT(), ok("continued after the edit")]);
	const id = "retrytest0000000000000000000006";
	hub.getSession(id, {
		messages: [
			{ role: "user", content: [{ type: "text", text: "original question" }], timestamp: 0 },
			{ role: "assistant", content: [{ type: "text", text: "old answer" }], stopReason: "stop", timestamp: 1 },
		],
	});
	await hub.editCommit(id, 0, "edited question");
	check("edit parked the removed tail as a version",
		versions.records.length === 1 && versions.records[0].reason === "edit" && versions.records[0].messages.length === 2,
		JSON.stringify(versions.records.map((r) => [r.vid, r.reason, r.messages.length])));
	await waitFor(() => msgsOf(hub, id).at(-1)?.stopReason === "error");
	check("the resubmit failed (429) with the version STILL parked", versions.records.length === 1 && msgsOf(hub, id).at(-1)?.stopReason === "error");

	const r = await hub.retry(id);
	const msgs = msgsOf(hub, id);
	check("retry continued the EDITED turn (one user turn, edited text)", r?.ok === true &&
		msgs.filter((m) => m.role === "user").length === 1 && textOf(msgs[0]) === "edited question",
		JSON.stringify(msgs.map((m) => [m.role, textOf(m).slice(0, 18)])));
	check("the answer from the retry landed", textOf(msgs[msgs.length - 1]).includes("continued after the edit"));
	check("version survives the retry (nothing removed it)", versions.records.length === 1);
}

// --- 7) retry refuses when nothing failed -----------------------------------
{
	const { hub, faux } = makeHub();
	faux.setResponses([ok("all good")]);
	const id = "retrytest0000000000000000000007";
	hub.getSession(id, { messages: [] });
	await hub.prompt(id, "hi");
	const r = await hub.retry(id);
	check("healthy transcript → retry refuses (no regeneration)", r?.ok === false && /nothing to retry/.test(String(r.reason)), JSON.stringify(r));
	check("transcript untouched", msgsOf(hub, id).length === 2 && faux.state.callCount === 1);
}

// --- 8) an error AFTER partial assistant content (the scary tail-surgery path) ---
{
	const { hub, faux } = makeHub();
	faux.setResponses([
		// a real 429 can land mid-stream: the partial assistant message must be dropped whole
		fauxAssistantMessage([fauxText("I started answering but the provider cut me off")], { stopReason: "error", errorMessage: "429 Too Many Requests (mid-stream)" }),
		ok("complete answer after the retry"),
	]);
	const id = "retrytest0000000000000000000008";
	hub.getSession(id, { messages: [] });
	await hub.prompt(id, "long question");
	let msgs = msgsOf(hub, id);
	check("partial content + error is the terminal message", msgs.length === 2 && msgs[1].stopReason === "error" && textOf(msgs[1]).includes("cut me off"), JSON.stringify(msgs.map((m) => [m.role, m.stopReason])));
	await hub.retry(id);
	msgs = msgsOf(hub, id);
	check("the partial text is gone (whole message dropped, not appended to)", !textOf(msgs[1]).includes("cut me off") && textOf(msgs[1]).includes("complete answer"), textOf(msgs[1]).slice(0, 40));
	check("still exactly one user turn", msgs.filter((m) => m.role === "user").length === 1);
}

// --- 9) Retry-After overrides the computed backoff ----------------------------
{
	const { hub, faux } = makeHub();
	hub.setAutoRetry({ enabled: true, attempts: 2, delayMs: 10 });
	faux.setResponses([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests — retry after 1" }),
		ok("after honouring retry-after"),
	]);
	const id = "retrytest0000000000000000000009";
	hub.getSession(id, { messages: [] });
	await hub.prompt(id, "hi");
	await sleep(400);
	const early = textOf(msgsOf(hub, id).at(-1)).includes("after honouring retry-after");
	check("did NOT retry before the requested wait (10 ms delay overridden by retry-after: 1)", early === false, early ? "retried too early" : "");
	const later = await waitFor(() => textOf(msgsOf(hub, id).at(-1)).includes("after honouring retry-after"), 4000);
	check("retried after the requested wait", later);
}

// --- 4) retry after a 429 that killed the run MID-TOOL-ROUND (user report) ----
// "toolcall and assistant turn removed after clicking retry": transcript ends
// user → assistant(thinking+toolCall, NO result) → assistant(429). The old
// repair stripped the dangling call → assistant tail → RESEND fallback
// truncated the whole turn. Now the call gets an interrupted toolResult and
// retry continues FROM the toolcall.
{
	const { hub, faux } = makeHub();
	faux.setResponses([ok("continued after the interrupted tool")]);
	const id = "retrytest0000000000000000000004";
	hub.getSession(id, {
		messages: [
			{ role: "user", content: [{ type: "text", text: "run the tool" }], timestamp: 0 },
			{ role: "assistant", content: [{ type: "thinking", thinking: "let me count" }, { type: "toolCall", id: "cx", name: "countme", arguments: {} }], stopReason: "toolUse", timestamp: 1 },
			// placeholder result so the call survives getSession's hydration repair
			// (normalizeRestoredMessages strips dangling calls) — removed right after
			// to recreate the LIVE pre-retry shape: the 429 killed the run before the
			// tool ever produced a result
			{ role: "toolResult", toolCallId: "cx", toolName: "countme", content: [{ type: "text", text: "placeholder" }], timestamp: 2 },
			{ role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "429 Too Many Requests — rate limit exceeded", timestamp: 3 },
		],
	});
	hub.sessions.get(id).agent.state.messages.splice(2, 1); // cx now dangles, as live
	const r = await hub.retry(id);
	const msgs = msgsOf(hub, id);
	check("mode = continue (NOT the resend fallback)", r?.ok === true && r.mode === "continue", JSON.stringify(r));
	check("the toolCall + thinking turn SURVIVES", msgs.some((m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((p) => p.type === "toolCall" && p.id === "cx")));
	check("a synthetic interrupted toolResult was created", msgs.some((m) => m.role === "toolResult" && m.toolCallId === "cx" && m.isError === true));
	check("still one user turn", msgs.filter((m) => m.role === "user").length === 1);
	check("the retried answer landed", textOf(msgs[msgs.length - 1]).includes("continued after the interrupted tool"));
}

// --- 5) same death, but the dangling call was ALREADY stripped (restart or ---
// prompt repair ran first): the transcript ends on a DEAD-END assistant
// (toolUse, no calls). The dead-end is popped so retry continues from the user
// turn via continue() — the RESEND fallback (full user-turn re-add) must not fire.
{
	const { hub, faux } = makeHub();
	faux.setResponses([ok("recovered from the dead end")]);
	const id = "retrytest0000000000000000000005";
	hub.getSession(id, {
		messages: [
			{ role: "user", content: [{ type: "text", text: "run the tool" }], timestamp: 0 },
			{ role: "assistant", content: [{ type: "thinking", thinking: "let me count" }], stopReason: "toolUse", timestamp: 1 },
			{ role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "429 Too Many Requests — rate limit exceeded", timestamp: 2 },
		],
	});
	const r = await hub.retry(id);
	const msgs = msgsOf(hub, id);
	check("dead-end: mode = continue (NOT resend)", r?.ok === true && r.mode === "continue", JSON.stringify(r));
	check("dead-end: the broken thinking turn is gone", !msgs.some((m) => m.role === "assistant" && m.stopReason === "toolUse"));
	check("dead-end: still one user turn", msgs.filter((m) => m.role === "user").length === 1);
	check("dead-end: the retried answer landed", textOf(msgs[msgs.length - 1]).includes("recovered from the dead end"));
}

// --- 6) auto-retry UI: cancel + fire-time guards (user request 2026-10-24) ----
// the pending retry must be VISIBLE (runtime.retry) and CANCELLABLE — and the
// old bugs stay dead: disable cancels pending timers (A1), the callback rechecks
// enabled/discarded/compacting at fire time, and a refusal burns NO attempt (A2).
{
	const { hub, faux } = makeHub();
	hub.setAutoRetry({ enabled: true, attempts: 3, delayMs: 50 });
	faux.setResponses([RATE_LIMIT()]);
	const id = "retrytest0000000000000000000006";
	hub.getSession(id, { messages: [] });
	await hub.prompt(id, "hello");
	const entry = hub.sessions.get(id);
	// scheduled: runtime.retry is server-driven (every device renders the countdown)
	const rt1 = hub.getRuntime(id);
	check("pending retry ships on the runtime frame", rt1?.retry?.state === "scheduled" && rt1.retry.attempt === 1 && rt1.retry.attempts === 3 && typeof rt1.retry.retryAt === "number" && typeof rt1.retry.epoch === "number", JSON.stringify(rt1?.retry));
	// CANCEL: this pending retry only — auto-retry stays enabled, attempt NOT burned
	const rc = hub.cancelPendingRetry(id);
	check("cancelPendingRetry ok", rc?.ok === true, JSON.stringify(rc));
	check("cancel clears the runtime marker", hub.getRuntime(id)?.retry === undefined);
	check("cancel does not burn the attempt", entry.retryAttempts === 0);
	// a NEW failure still auto-schedules (auto-retry itself is still on)
	faux.setResponses([RATE_LIMIT()]);
	await hub.prompt(id, "again");
	check("cancel keeps auto-retry enabled (next failure re-schedules)", hub.getRuntime(id)?.retry?.state === "scheduled" && hub.getRuntime(id)?.retry?.attempt === 1, JSON.stringify(hub.getRuntime(id)?.retry));
}
{
	const { hub, faux } = makeHub();
	hub.setAutoRetry({ enabled: true, attempts: 3, delayMs: 400 });
	faux.setResponses([RATE_LIMIT()]);
	const id = "retrytest0000000000000000000007";
	hub.getSession(id, { messages: [] });
	await hub.prompt(id, "hello");
	check("(disable) pending before the timer fires", hub.getRuntime(id)?.retry?.state === "scheduled");
	hub.setAutoRetry({ enabled: false }); // A1: must cancel the ALREADY-SCHEDULED timer
	const callsAfterDisable = faux.calls ?? 0;
	await new Promise((r) => setTimeout(r, 650)); // past the original fire time
	check("disable cancels the pending retry (A1) — nothing fired", hub.sessions.get(id).retryPending === null && hub.getRuntime(id)?.retry === undefined && msgsOf(hub, id).at(-1)?.stopReason === "error", JSON.stringify(hub.getRuntime(id)?.retry));
	check("disable cleared the retryNote", hub.sessions.get(id).retryNote === null);
}
{
	const { hub, faux } = makeHub();
	hub.setAutoRetry({ enabled: true, attempts: 3, delayMs: 30 });
	faux.setResponses([RATE_LIMIT()]);
	const id = "retrytest0000000000000000000008";
	hub.getSession(id, { messages: [] });
	await hub.prompt(id, "hello");
	const entry = hub.sessions.get(id);
	entry.compacting = true; // compaction starts AFTER scheduling, BEFORE firing
	// waitMs = delayMs(30) + jitter(0-250) — poll instead of a fixed sleep
	await waitFor(() => entry.retryPending === null && entry.retryNote === null);
	check("fire-time compacting guard: NO attempt burned (A2)", entry.retryAttempts === 0 && entry.retryPending === null && entry.retryNote === null, JSON.stringify({ attempts: entry.retryAttempts, note: entry.retryNote }));
	entry.compacting = false;
	faux.setResponses([RATE_LIMIT()]);
	await hub.prompt(id, "later");
	check("budget intact — next failure is still attempt 1", hub.getRuntime(id)?.retry?.attempt === 1, JSON.stringify(hub.getRuntime(id)?.retry));
	hub.setAutoRetry({ enabled: false }); // do not leak this timer into later faux-provider tests
}

// --- 10) transient-503 schedule: 3/6/9/10/30s, capped, Retry-After aware ---
{
	const opts = { delayMs: AUTO_RETRY_DEFAULTS.delayMs, maxDelayMs: AUTO_RETRY_DEFAULTS.maxDelayMs, random: 0 };
	const w1 = retryWaitMs({ ...opts, attempt: 1, errorMessage: "503 Service Unavailable" });
	const w2 = retryWaitMs({ ...opts, attempt: 2, errorMessage: "503 Service Unavailable" });
	const w3 = retryWaitMs({ ...opts, attempt: 3, errorMessage: "503 Service Unavailable" });
	const w4 = retryWaitMs({ ...opts, attempt: 4, errorMessage: "503 Service Unavailable" });
	const w5 = retryWaitMs({ ...opts, attempt: 5, errorMessage: "503 Service Unavailable" });
	check("503 waits follow 3s → 6s → 9s → 10s → 30s",
		w1.backoffMs === 3000 && w2.backoffMs === 6000 && w3.backoffMs === 9000 && w4.backoffMs === 10000 && w5.backoffMs === 30000);
	check("10% jitter is included and bounded to 5s", w1.waitMs === 3300 && w5.waitMs === 33000 && w5.jitterMs === 3000);
	const later = retryWaitMs({ ...opts, attempt: 6, errorMessage: "503 Service Unavailable" });
	check("later attempts repeat the 30s cap", later.backoffMs === 30000 && later.waitMs === 33000);
	const custom = retryWaitMs({ attempt: 3, delayMs: 10000, maxDelayMs: 120000, random: 0, errorMessage: "503" });
	check("custom base delays still use exponential backoff", custom.backoffMs === 40000 && custom.waitMs === 44000);
	const retryAfter = retryWaitMs({ ...opts, attempt: 3, errorMessage: "503 — retry-after: 60" });
	check("a longer Retry-After overrides the scheduled backoff", retryAfter.retryAfterMs === 60000 && retryAfter.waitMs === 65000);
	const hugeAfter = retryWaitMs({ ...opts, attempt: 1, errorMessage: "503 — retry-after: 999" });
	check("Retry-After is honoured up to five minutes", hugeAfter.retryAfterMs === 300000 && hugeAfter.waitMs === 305000);
	const queueWait = retryWaitMs({ ...opts, attempt: 1, errorMessage: QUEUE_OVERLOAD });
	check("router max_wait_ms is NOT a sleep hint: no retry-after, first hop skipped to 6s", queueWait.queueLimited === true && queueWait.retryAfterMs === 0 && queueWait.backoffMs === 6000 && queueWait.waitMs === 6600);
	const queueLater = retryWaitMs({ ...opts, attempt: 3, errorMessage: QUEUE_OVERLOAD });
	check("queue-limited later attempts still follow the schedule", queueLater.backoffMs === 9000 && queueLater.waitMs === 9900);
	const zero = retryWaitMs({ attempt: 1, delayMs: 0, maxDelayMs: 120000, random: 0 });
	check("zero configured delay stays zero (no hidden fallback)", zero.waitMs === 0);
}
{
	const { hub } = makeHub();
	const defaults = hub.setAutoRetry({ enabled: true });
	check("hub defaults are 5 attempts / 3s base / 30s cap", defaults.attempts === 5 && defaults.delayMs === 3000 && defaults.maxDelayMs === 30000);
	const zero = hub.setAutoRetry({ enabled: true, attempts: 0, delayMs: 0 });
	check("hub respects explicit zero attempts and delay", zero.attempts === 0 && zero.delayMs === 0);
}
{
	const { hub, faux } = makeHub();
	hub.setAutoRetry({ enabled: true, attempts: 3, delayMs: 20, maxDelayMs: 100 });
	const unavailable = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: KIMI_503 });
	faux.setResponses([unavailable(), unavailable(), ok("Kimi recovered after backoff")]);
	const id = "retrytest0000000000000000000503";
	hub.getSession(id, { messages: [] });
	await hub.prompt(id, "test Kimi retry");
	const recovered = await waitFor(() => textOf(msgsOf(hub, id).at(-1)).includes("Kimi recovered after backoff"));
	check("two transient Kimi 503s recover on the third model call", recovered && faux.state.callCount === 3, `calls=${faux.state.callCount} messages=${JSON.stringify(msgsOf(hub, id).map((m) => ({ role: m.role, stopReason: m.stopReason, error: m.errorMessage, text: textOf(m) })))}`);
	check("503 retries still resume one user turn", msgsOf(hub, id).filter((m) => m.role === "user").length === 1);
}

// --- 11) a dispatch refusal/throw does not silently kill the retry chain -------------
{
	const { hub, faux } = makeHub();
	hub.setAutoRetry({ enabled: true, attempts: 2, delayMs: 20, maxDelayMs: 100 });
	faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: KIMI_503 })]);
	const id = "retrytest000000000000000dispatch";
	hub.getSession(id, { messages: [] });
	await hub.prompt(id, "test dispatch recovery");
	let dispatches = 0;
	hub.retry = async () => {
		dispatches++;
		if (dispatches === 1) return { ok: false, reason: "a run is already streaming" };
		return { ok: true };
	};
	const rescheduled = await waitFor(() => hub.getRuntime(id)?.retry?.attempt === 2 && dispatches === 1);
	check("an ok:false dispatch schedules the next attempt", rescheduled, JSON.stringify(hub.getRuntime(id)?.retry));
	const finished = await waitFor(() => dispatches === 2);
	check("the rescheduled dispatch actually fires", finished && hub.sessions.get(id).retryAttempts === 2);
	hub.setAutoRetry({ enabled: false });
}
{
	const { hub, faux } = makeHub();
	hub.setAutoRetry({ enabled: true, attempts: 2, delayMs: 20, maxDelayMs: 100 });
	faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: KIMI_503 })]);
	const id = "retrytest000000000000dispatchthrow";
	hub.getSession(id, { messages: [] });
	await hub.prompt(id, "test thrown dispatch recovery");
	let dispatches = 0;
	hub.retry = async () => { dispatches++; if (dispatches === 1) throw new Error("temporary dispatch throw"); return { ok: true }; };
	const rescheduled = await waitFor(() => hub.getRuntime(id)?.retry?.attempt === 2 && dispatches === 1);
	check("a thrown dispatch also reschedules", rescheduled);
	await waitFor(() => dispatches === 2);
	check("the throw recovery dispatched twice", dispatches === 2);
	hub.setAutoRetry({ enabled: false });
}

// --- 12) fresh hub auto-retries WITHOUT any WS set-auto-retry -------------------
// Regression: the constructor used to leave autoRetry undefined, which the scheduler
// reads as disabled — REST prompts (/api/agent/prompt) and peer child runs have no
// UI attach, so their 503s never retried until some unrelated client attached.
{
	const { hub, faux } = makeHub();
	check("fresh hub has auto-retry enabled with the default 5× 3/6/9/10/30s schedule",
		hub.autoRetry?.enabled === true && hub.autoRetry?.attempts === 5 && hub.autoRetry?.delayMs === 3000 && hub.autoRetry?.maxDelayMs === 30000,
		JSON.stringify(hub.autoRetry));
	// no setAutoRetry call at all: simulate a REST-only run with one Kimi 503 then success
	faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: KIMI_503 }), ok("recovered without any client attach")]);
	const id = "retrytest00000000000noattach";
	hub.getSession(id, { messages: [] });
	await hub.prompt(id, "rest-style prompt");
	const recovered = await waitFor(() => textOf(msgsOf(hub, id).at(-1)).includes("recovered without any client attach"), 9000);
	check("503 auto-retries even when no client ever pushed retry settings", recovered && faux.state.callCount === 2, `calls=${faux.state.callCount}`);
	hub.setAutoRetry({ enabled: false });
}
// --- 13) failure detection also accepts a bare errorMessage (no stopReason error) --
{
	const { hub } = makeHub();
	const id = "retrytest000000000000errormsg";
	hub.getSession(id, {
		messages: [
			{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 },
			{ role: "assistant", content: [{ type: "text", text: "" }], stopReason: "stop", errorMessage: KIMI_503, timestamp: 1 },
		],
	});
	const entry = hub.sessions.get(id);
	const { failed } = hub._settleRuntime(id, entry);
	check("_settleRuntime treats a bare errorMessage as a failed run (matches the peer path)", failed === true);
	check("a bare errorMessage is classified retryable", hub._isRetryableError({ errorMessage: KIMI_503 }) === true);
}

// --- 14) global in-flight LLM cap: concurrent sessions share one semaphore --------
// Arena guidance on NVIDIA queue max_wait_ms 503s: cap in-flight requests per key (1-2);
// retry storms from concurrent sessions keep the router queue pegged.
{
	let inflight = 0, maxInflight = 0;
	const step = async () => { inflight++; maxInflight = Math.max(maxInflight, inflight); await sleep(80); inflight--; return ok("x"); };
	const { hub, faux } = makeHub({ llmConcurrency: 1 });
	faux.setResponses([step, step, step, step]);
	hub.getSession("conc-a-0000000000000000000001", { messages: [] });
	hub.getSession("conc-b-0000000000000000000002", { messages: [] });
	await Promise.all([hub.prompt("conc-a-0000000000000000000001", "a"), hub.prompt("conc-b-0000000000000000000002", "b")]);
	check("cap=1 serializes cross-session LLM calls", maxInflight === 1, `maxInflight=${maxInflight}`);
	hub.setAutoRetry({ enabled: false });
}
{
	let inflight = 0, maxInflight = 0;
	const step = async () => { inflight++; maxInflight = Math.max(maxInflight, inflight); await sleep(80); inflight--; return ok("x"); };
	const { hub, faux } = makeHub({ llmConcurrency: 0 }); // unlimited
	faux.setResponses([step, step, step, step]);
	hub.getSession("conc-c-0000000000000000000003", { messages: [] });
	hub.getSession("conc-d-0000000000000000000004", { messages: [] });
	await Promise.all([hub.prompt("conc-c-0000000000000000000003", "c"), hub.prompt("conc-d-0000000000000000000004", "d")]);
	check("cap=0 allows concurrent LLM calls", maxInflight === 2, `maxInflight=${maxInflight}`);
	hub.setAutoRetry({ enabled: false });
}
{
	const { hub } = makeHub();
	check("default hub cap is 2 (PI_WEB_LLM_CONCURRENCY)", hub.llmConcurrency === 2, String(hub.llmConcurrency));
}

console.log(`\n[retry] ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
