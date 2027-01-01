// Chat UI (plan.md P1) — Preact replacement for pi-web-ui ChatPanel/AgentInterface.
//
// Render rules (plan §2.2, grok-reviewed):
//  - Final messages (agent.state.messages) render text as MARKDOWN; the in-flight
//    state.streamingMessage renders PLAIN TEXT (never marked per delta).
//    message_update is a full-content snapshot — we always render from state
//    (one source of truth), never append deltas, so late updates can't dupe.
//  - Thinking parts → separate collapsible <details>, plain text (never folded
//    into the markdown document — scrambles fences).
//  - ToolCall parts → never markdown; rows keyed by toolCallId (never index).
//    Matching toolResult renders inline via the toolCallId map.
//  - stopReason "aborted"|"error" → frozen + distinct chrome (Retry in P2 must
//    not double-run a cancelled tool).
//  - tool_execution_update partials stay in a UI-ONLY map (loop invariant §2.8
//    #2: partials never enter messages/convertToLlm).
//  - XSS: assistant text is untrusted → renderMarkdown() sanitizes (DOMPurify).
// Loop invariants honored: replace-not-clear rendering (no message_end clears),
// idle re-sync handled in main.tsx (agent_end → notify after waitForIdle).
import type { Agent } from "@earendil-works/pi-agent-core";
import type {
	AssistantMessage,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
	UserMessage,
} from "@earendil-works/pi-ai";
import { Fragment } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type StateUpdater } from "preact/hooks";
// file-attachments is imported below; useMemo memoizes the display parse per message text
import type { SystemNotificationMessage } from "../llm.js";
import { getAppStorage } from "../storage.js";
import { looksLikeAuthError, createApiKeyResolver } from "./proxy-stream.js";
import { copyText } from "../id.js";
import { gateIndex, gateSeqOfLastTurns, prevUserSeq, resolveGateSeq } from "../../lib/display-gate.mjs";
import { clampThinkingLevelForModel, supportedThinkingLevels } from "../../lib/thinking-levels.mjs";
import { FilePickerDialog, type PickedFile } from "./file-picker.js";
// whole-session find (user request 2026-10-28): bar + read-only peek of a hit that is
// outside the live window. Search itself is SERVER-side (lib/session-search.mjs).
import { ChatFindBar, PeekSheet, type FindHit, type FindMeta } from "./find.js";
import { TerminalPanel, termBus } from "./terminal.js";
import { renderMarkdown } from "./markdown.js";
// egress media (plan §2.2b): a transcript image part may carry only a hash → hydrate before re-sending
import { hydrateImageParts, currentSessionId } from "./media.js";
// subagents/peers (plan-subagents.md M3): the strip under the composer + the peer transcript panel
import { PeerStrip, PeerPanel } from "./peers.js";
import type { Peer } from "./peer-store.js";
// the browser half of the image policy: resize/re-encode per Settings → Data use, then upload the
// BYTES and send a hash (no base64 up, none in the transcript, none in the session file)
import { base64ToBlob, blobToBase64, encodeForModel, uploadImage } from "../image-encode.js";
import { inlineTextAttachments, splitFileAttachments, fenceCode, type FileAttachmentSegment } from "./file-attachments.js";
// device file attachments + clipboard code parsing (2026-12-22): pure modules, node-tested
// (tests/device-attachments.test.mjs, tests/clipboard-code.test.mjs import them via node's type
// stripping, so their internal imports carry .ts specifiers).
import { readDeviceText, isDeviceTextCandidate, deviceName, uniquePath, utf8Bytes, DEVICE_MAX, DEVICE_TOTAL_MAX, PASTE_OFFER_BYTES } from "./device-attachments.ts";
import { parseClipboardCode } from "./clipboard-code.ts";
// OPTIONAL paste language detection: hljs is already in the bundle (markdown.ts/file-picker); the
// parser only uses it when injected here — dominance-gated, size-capped, keyword table otherwise
import hljs from "highlight.js";
const ARG_PREVIEW_MAX = 160;
const OUTPUT_TAIL_MAX = 2000;
const PARTIAL_STORE_MAX = 4096; // cap UI-only partial strings (bash can stream MBs)
const HLJS_MAX_INPUT = 20000; // ReDoS guard: hljs grammars don't throw on pathological input

// one attachment in the composer: `hash` = the bytes live on the server (so the send carries a
// reference), `data` = the encoded base64, used for the chip preview and as the offline fallback
type ComposerImage = { name: string; data: string; mimeType: string; preview: string; hash?: string; bytes?: number };

// stable message keys: retry/edit/injected messages (P2) shift indices, which
// would remount every later bubble and collapse all <details>. WeakMap ids are
// assigned on first sight and live as long as the message object.
const msgIds = new WeakMap<object, string>();
let msgSeq = 0;
function keyOf(m: object): string {
	let id = msgIds.get(m);
	if (!id) {
		id = `m${++msgSeq}`;
		msgIds.set(m, id);
	}
	return id;
}

// ----------------------------------------------------------------------------
// helpers
// ----------------------------------------------------------------------------
function textOf(content: string | Array<TextContent | any> | undefined | null): string {
	if (!content) return "";
	if (typeof content === "string") return content;
	return content
		.filter((c) => c?.type === "text")
		.map((c) => (c as TextContent).text || "")
		.join("\n");
}

function safeStringify(value: unknown, max: number): string {
	let s: string;
	try {
		s = JSON.stringify(value);
	} catch {
		s = String(value);
	}
	if (s === undefined) return "";
	if (max !== Infinity && s.length > max) s = s.slice(0, max) + "…";
	return s;
}

/** Parity with pi-web-ui formatUsage (dist/utils/format.js) + M tier. */
function formatTokenCount(count: number): string {
	if (count >= 1000000) {
		const m = count / 1000000;
		return `${m >= 10 ? Math.round(m) : Math.round(m * 10) / 10}M`;
	}
	if (count < 1000) return String(count);
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	return `${Math.round(count / 1000)}k`;
}

function formatUsage(u: AssistantMessage["usage"]): string {
	if (!u) return "";
	const parts: string[] = [];
	if (u.input) parts.push(`↑${formatTokenCount(u.input)}`);
	if (u.output) parts.push(`↓${formatTokenCount(u.output)}`);
	if (u.cacheRead) parts.push(`R${formatTokenCount(u.cacheRead)}`);
	if (u.cacheWrite) parts.push(`W${formatTokenCount(u.cacheWrite)}`);
	if (u.cost?.total) parts.push(`$${u.cost.total.toFixed(4)}`);
	return parts.join(" ");
}

// ----------------------------------------------------------------------------
// message components
// ----------------------------------------------------------------------------
function FileAttachmentDetails({ file, onOpenFile }: { file: FileAttachmentSegment; onOpenFile?: (path: string) => void }) {
	const name = file.path.split(/[\\/]/).pop() || file.path;
	const lines = file.content ? file.content.split(/\r\n|\r|\n/).length : 0;
	return (
		<details class="pw-user-attachment" data-file-path={file.path}>
			<summary title={`${file.path} — click to show or hide the attached contents`}>
				<span class="pw-user-attachment-chevron" aria-hidden="true">▸</span>
				<span class="pw-user-attachment-icon" aria-hidden="true">📄</span>
				<span class="pw-user-attachment-name">{name}</span>
				<span class="pw-user-attachment-meta">{lines} {lines === 1 ? "line" : "lines"}</span>
			</summary>
			<div class="pw-user-attachment-body">
				<div class="pw-user-attachment-toolbar">
					{onOpenFile ? (
						<button type="button" class="pw-user-attachment-path pw-user-attachment-path-btn" title={`View ${file.path} in the workspace`} onClick={() => onOpenFile(file.path)}>{file.path}</button>
					) : (
						<span class="pw-user-attachment-path" title={file.path}>{file.path}</span>
					)}
					{onOpenFile && (
						<button type="button" class="pw-user-file" title={`View ${file.path} in the workspace`} onClick={() => onOpenFile(file.path)}>
							↗ open file
						</button>
					)}
				</div>
				<pre class="pw-user-attachment-content"><code>{file.content || "(empty file)"}</code></pre>
			</div>
		</details>
	);
}

function UserBubble({ message, onOpenFile, index, canMutate, onEditMessage, editing, onSaveEdit, onCancelEdit, dimmed }: { message: UserMessage; onOpenFile?: (path: string) => void; index?: number; canMutate?: boolean; onEditMessage?: (i: number) => void; editing?: boolean; onSaveEdit?: (i: number, text: string) => void; onCancelEdit?: () => void; dimmed?: boolean }) {
	// The complete inline text still goes to the model and the inline editor. For display only,
	// attached files become collapsed <details>; ordinary prompt segments stay visible.
	const text = textOf(message.content);
	// parse once per exact message text, not on every render of a large attachment bubble
	const segments = useMemo(() => splitFileAttachments(text), [text]);
	const hasFiles = segments.some((s) => s.type === "file");
	// INLINE EDIT (llama.cpp-webui parity, user design 2026-10-23): ✎ turns THIS
	// bubble into a textarea — nothing is sent, no version is made, until the
	// user saves a DIFFERENT text ("Resubmit"). Esc/cancel reverts. Enter =
	// newline (an EDITING context — ChatGPT parity); Ctrl/Cmd+Enter submits.
	const [draft, setDraft] = useState(text);
	const taRef = useRef<HTMLTextAreaElement | null>(null);
	const editBtnRef = useRef<HTMLButtonElement | null>(null);
	useEffect(() => {
		if (!editing) return;
		setDraft(text);
		// focus + cursor at END (arena review: cursor at end, not select-all)
		const ta = taRef.current;
		if (ta) {
			ta.focus();
			const n = ta.value.length;
			try { ta.setSelectionRange(n, n); } catch { /* noop */ }
			autoGrow(ta);
		}
	}, [editing]);
	const autoGrow = (el: HTMLTextAreaElement) => {
		el.style.height = "0";
		el.style.height = Math.min(el.scrollHeight, 320) + "px";
	};
	const cancel = () => {
		onCancelEdit?.();
		// arena review: focus must return to the ✎ trigger (focus-within reveals it)
		setTimeout(() => editBtnRef.current?.focus(), 0);
	};
	const actions = canMutate && typeof index === "number" && onEditMessage && !editing;
	// LONG-PRESS → edit (mobile multi-line entry, sonnet-5 design 2026-10-24):
	// touch/pen only (mouse long-press fights text-drag-select), 480ms (~native
	// window), 10px move-slop cancels on scroll, fire-time selection check (the OS
	// mid-selection-drag wins), haptic tick, ✎ stays as the explicit control.
	const pressRef = useRef<{ x: number; y: number; id: number } | null>(null);
	const pressTimer = useRef<number | null>(null);
	const [pressed, setPressed] = useState(false);
	const clearPress = () => {
		if (pressTimer.current) { clearTimeout(pressTimer.current); pressTimer.current = null; }
		pressRef.current = null;
		setPressed(false);
	};
	useEffect(() => clearPress, []); // unmount mid-press: no late onEditMessage
	const pressFire = () => {
		const sel = window.getSelection?.()?.toString();
		clearPress();
		if (sel) return; // user was selecting text, not requesting edit
		if (typeof index !== "number") return;
		if (navigator.vibrate) { try { navigator.vibrate(12); } catch { /* unsupported */ } }
		onEditMessage?.(index);
	};
	const onBubblePointerDown = (e: any) => {
		if (!canMutate) return;
		if (e.pointerType !== "touch" && e.pointerType !== "pen") return; // desktop: ✎ only
		if ((e.target as HTMLElement)?.closest?.(".pw-msg-act")) return; // press ON ✎ = tap
		if (pressRef.current) return; // defensive multitouch: one pointer at a time
		pressRef.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
		setPressed(true);
		pressTimer.current = window.setTimeout(pressFire, 480);
	};
	const onBubblePointerMove = (e: any) => {
		const s = pressRef.current;
		if (!s || s.id !== e.pointerId) return;
		if (Math.hypot(e.clientX - s.x, e.clientY - s.y) > 10) clearPress(); // scroll
	};
	const onBubblePointerEnd = (e: any) => {
		if (pressRef.current?.id === e.pointerId) clearPress();
	};
	const onBubbleContextMenu = (e: any) => {
		if (canMutate && !editing) e.preventDefault(); // our long-press owns the hold gesture (iOS callout / Android menu)
	};
	return (
		<div class={"pw-msg-row pw-user-row" + (dimmed ? " pw-will-replace" : "")}>
			{editing ? (
				<div class="pw-editing-row">
					<div class="pw-edit-card">
						<textarea
							ref={taRef}
							class="pw-edit-ta"
							value={draft}
							aria-label="Edit message"
							onInput={(e: any) => { setDraft(e.currentTarget.value); autoGrow(e.currentTarget); }}
							onKeyDown={(e: any) => {
								if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); onSaveEdit?.(index!, draft); } // index is render-derived (seq-anchored)
								else if (e.key === "Escape") { e.preventDefault(); cancel(); }
							}}
						/>
						<div class="pw-edit-actions">
							<button type="button" class="pw-edit-cancel" onClick={cancel}>cancel</button>
							<button type="button" class="pw-edit-save" title="Resubmit (Ctrl+Enter) — the old turn (prompt + responses) is saved as a restorable version (🕘), then the edited message re-prompts" onClick={() => onSaveEdit?.(index!, draft)}>Resubmit</button>
						</div>
					</div>
				</div>
			) : (
				<>
				{actions && (
					<div class="pw-msg-actions">
						{onEditMessage && <button ref={editBtnRef} type="button" class="pw-msg-act" aria-label="Edit message" title="Edit message — the old turn becomes a restorable version when you save a different text" onClick={() => onEditMessage(index)}>✎</button>}
					</div>
				)}
				<div
					class={"pw-msg pw-user" + (hasFiles ? " pw-user-has-files" : "") + (pressed ? " pw-msg--pressed" : "")}
					onPointerDown={onBubblePointerDown}
					onPointerMove={onBubblePointerMove}
					onPointerUp={onBubblePointerEnd}
					onPointerCancel={onBubblePointerEnd}
					onContextMenu={onBubbleContextMenu}
				>
					<div class="pw-user-content">
						{segments.map((segment, i) => segment.type === "file" ? (
							<FileAttachmentDetails key={`file:${i}`} file={segment} onOpenFile={onOpenFile} />
						) : (
							<div key={`text:${i}`} class="pw-text-plain">{segment.text}</div>
						))}
					</div>
				</div>
				</>
			)}
		</div>
	);
}

function ThinkingBlock({ part, streaming }: { part: ThinkingContent; streaming: boolean }) {
	return (
		<details class="pw-think" open={streaming ? true : undefined}>
			<summary>{part.redacted ? "Thinking (redacted)" : "Thinking"}</summary>
			<div class="pw-text-plain pw-think-body">{part.thinking || "…"}</div>
		</details>
	);
}

function ToolRow({
	call,
	result,
	pending,
	partialText,
	parentStop,
	onOpenPeer,
}: {
	call: ToolCall;
	result?: ToolResultMessage;
	pending?: boolean;
	partialText?: string;
	parentStop?: string;
	onOpenPeer?: (peer: Peer) => void;
}) {
	const running = pending && !result;
	const isError = result?.isError === true;
	// grok P1 review: after abort/error with no toolResult the row must NOT say
	// "queued" — it inherits the parent message's stopReason chrome.
	const orphaned = !running && !result && (parentStop === "aborted" || parentStop === "error");
	const output = result ? textOf(result.content) : "";
	const shown = running ? partialText || "" : output;
	const tail = shown.length > OUTPUT_TAIL_MAX ? "…" + shown.slice(-OUTPUT_TAIL_MAX) : shown;
	const state = running ? "running" : result ? (isError ? "error" : "ok") : orphaned ? parentStop : "queued";
	return (
		<details class={"pw-tool" + (isError ? " pw-tool-error" : "") + (running ? " pw-tool-running" : "")}>
			<summary>
				<span class="pw-tool-name">{call.name}</span>
				<span class="pw-tool-args">{safeStringify(call.arguments, ARG_PREVIEW_MAX)}</span>
				<span class={"pw-tool-state pw-state-" + state}>
					{state === "running"
						? "running…"
						: state === "error"
							? "✗ error"
							: state === "ok"
							? "✓"
							: state === "aborted"
							? "⏹ aborted"
							: "queued"}
				</span>
			</summary>
			<div class="pw-tool-body">
				{call.name === "subagent" && (() => {
					// the delegation's result carries the child's session id + status (the frozen schema), so
					// the row can open the peer's transcript — the same affordance the bash row has for the dock
					const d = (result as any)?.details;
					const peerId = d?.peerId || (call.arguments as any)?.peerId;
					if (!peerId || !onOpenPeer) return null;
					return (
						<div class="pw-tool-termrow">
							<button
								type="button"
								class="pw-mini-btn"
								title="Open this peer's own transcript (its messages, tools and report)"
								onClick={() => onOpenPeer({ id: String(peerId), role: d?.role || (call.arguments as any)?.role || null, model: d?.model || null, status: d?.status === "ok" ? "idle" : (d?.status || "idle"), startedAt: null, endedAt: null, elapsedMs: 0, sessionId: d?.sessionId || null, taskPreview: String((call.arguments as any)?.task || "").slice(0, 180) } as Peer)}
							>
								↗ peer transcript
							</button>
						</div>
					);
				})()}
				{call.name === "bash" && typeof (call.arguments as any)?.command === "string" && (
					<div class="pw-tool-termrow">
						<button
							type="button"
							class="pw-mini-btn"
							title="Run this command in the terminal dock (shares the shell's cwd/env)"
							onClick={() => termBus.run(String((call.arguments as any).command))}
						>
							↗ terminal
						</button>
					</div>
				)}
				{call.arguments && Object.keys(call.arguments).length > 0 && (
					<pre class="pw-tool-args-full">{safeStringify(call.arguments, Infinity)}</pre>
				)}
				{tail && <pre class="pw-tool-out">{tail}</pre>}
			</div>
		</details>
	);
}

/** Server-driven pending auto-retry (auto-retry UI 2026-10-24, sonnet-5 design):
 *  countdown ticks locally from retryAt (epoch ms) — no server pushes needed;
 *  when remaining hits 0 the label goes indeterminate until the runtime frame
 *  resolves (the retry fired or was refused). Cancel cancels THIS pending retry
 *  only (auto-retry stays enabled); Retry now dispatches immediately. */
function RetryCountdown({ retryState, onCancel, onRetryNow }: { retryState: any; onCancel?: () => void; onRetryNow?: () => void }) {
	const [, setNow] = useState(0);
	useEffect(() => {
		const id = setInterval(() => setNow((n: number) => n + 1), 250);
		return () => clearInterval(id);
	}, []);
	const remaining = Math.max(0, (retryState.retryAt || 0) - Date.now());
	const pct = retryState.delayMs ? Math.min(1, 1 - remaining / retryState.delayMs) : 1;
	return (
		<div class="pw-retry-pending">
			<div class="pw-retry-countdown">
				<span class="pw-retry-countdown-text">
					{remaining > 0
						? `Retrying in ${Math.ceil(remaining / 1000)}s — attempt ${retryState.attempt}/${retryState.attempts}`
						: "Retrying…"}
				</span>
				<div class="pw-retry-countdown-bar" style={{ transform: `scaleX(${pct})` }} />
			</div>
			<div class="pw-retry-actions">
				{onCancel && <button type="button" class="pw-retry-cancel" onClick={onCancel}>Cancel</button>}
				{onRetryNow && <button type="button" class="pw-retry" onClick={onRetryNow}>Retry now</button>}
			</div>
		</div>
	);
}

function AssistantBubble({
    message,
    streaming,
    toolResults,
    pending,
    partials,
    isLast,
    onRetry,
    onRetryNow,
    onCancelRetry,
    retryState,
    dimmed,
    onOpenPeer,
    onContinue,
    }: {
	message: AssistantMessage;
	streaming: boolean;
	toolResults: Map<string, ToolResultMessage>;
	pending?: ReadonlySet<string>;
	partials?: Map<string, string>;
	isLast?: boolean;
	onOpenPeer?: (peer: Peer) => void;
	onRetry?: () => void;
	onRetryNow?: () => void;
	onCancelRetry?: () => void;
	retryState?: any;
	dimmed?: boolean;
	onContinue?: () => void;
	}) {
	const failed = message.stopReason === "error" || message.stopReason === "aborted";
	// LENGTH STOP (2026-12-22, user report "thinking turn ends without any special reason"): a
	// reasoning model can burn its WHOLE output budget on thinking — verified in the session
	// mirrors: z-ai/glm-5.3-flash, {output:4258, reasoning:4257}, content [thinking] only,
	// stopReason "length". The agent loop ends such a run like a normal completion (no tool
	// calls), and the UI only chrome'd error/aborted — so the turn looked like it just stopped.
	// Surface it, and offer a one-click follow-up (an idle PROMPT, not a steer: a finished run
	// cannot be steered).
	const hasText = message.content.some((c: any) => c.type === "text" && String(c.text || "").trim());
	const hasToolCall = message.content.some((c: any) => c.type === "toolCall");
	const showScheduledRetry = failed && !streaming && isLast && retryState?.state === "scheduled" && !!onCancelRetry;
	return (
	 <div class={"pw-msg pw-assistant" + (failed ? " pw-failed" : "") + (dimmed ? " pw-will-replace" : "")}>
			{message.content.map((part, i) => {
				if (part.type === "thinking") {
					return <ThinkingBlock key={i} part={part} streaming={streaming} />;
				}
				if (part.type === "toolCall") {
					return (
						<ToolRow
							key={part.id}
							call={part}
							result={toolResults.get(part.id)}
							pending={pending?.has(part.id)}
							partialText={partials?.get(part.id)}
							parentStop={streaming ? undefined : message.stopReason}
							onOpenPeer={onOpenPeer}
						/>
					);
				}
				// text
				return streaming ? (
					<div key={i} class="pw-text-plain">
						{part.text || "…"}
					</div>
				) : (
					<div key={i} class="pw-md" dangerouslySetInnerHTML={{ __html: renderMarkdownCached(part.text) }} />
				);
			})}
			{message.stopReason === "length" && !streaming && (
				<div class="pw-error-chrome pw-length-chrome" role="status">
					<span>⚠ Output limit reached{hasText ? " — the answer may be incomplete" : " — reasoning used the whole output budget before any answer"}</span>
					{isLast && !hasToolCall && onContinue && (
						<button class="pw-retry" title="Send “Continue — answer now.” as a follow-up (your draft and attachments are untouched)" onClick={onContinue}>Continue</button>
					)}
				</div>
			)}
			{failed && (
				<div class="pw-error-chrome">
					<span>
						{message.stopReason === "aborted" ? "⏹ Aborted" : "⚠ Error"}
						{message.errorMessage ? ` — ${message.errorMessage}` : ""}
					</span>
					{/* auto-retry UI (2026-10-24): the pending retry renders INSIDE the error
					    chrome (sonnet-5 design) — same row, same lifecycle; the countdown is
					    server-driven (retryAt epoch) with Cancel (this pending retry only) and
					    Retry now (immediate dispatch). Give-up shows its note + plain Retry. */}
					{showScheduledRetry && (
						<RetryCountdown retryState={retryState} onCancel={onCancelRetry} onRetryNow={onRetryNow || onRetry} />
					)}
					{/* aborted runs (user pressed Stop) get the same Retry: the hub drops the aborted
					    assistant tail and continues from the failure point (agent-hub _dropFailedTail) */}
					{!streaming && (message.stopReason === "error" || message.stopReason === "aborted") && isLast && !showScheduledRetry && (
						<>
							{retryState?.state === "given-up" && retryState.note && <span class="pw-retry-giveup-note">{retryState.note}</span>}
							{onRetry && (
								<button
									class="pw-retry"
									onClick={onRetry}
								>
									Retry
								</button>
							)}
						</>
					)}
				</div>
			)}
			{!streaming && (message.usage || textOf(message.content)) && (
				<div class="pw-meta">
					<span class="pw-usage">{formatUsage(message.usage)}</span>
					<button
						class="pw-copy"
						title="Copy message text"
						onClick={() => void copyText(textOf(message.content))}
					>
						Copy
					</button>
				</div>
			)}
		</div>
	);
}

function NotificationLine({ message }: { message: SystemNotificationMessage }) {
	let time = "";
	try {
		time = new Date(message.timestamp).toLocaleTimeString();
	} catch {
		/* noop */
	}
	return (
		<div class={"pw-note" + (message.variant === "destructive" ? " pw-note-destructive" : "")}>
			{message.message}
			{time && <span class="pw-note-time">{time}</span>}
		</div>
	);
}

function MessageView(props: {
	message: any;
	streaming?: boolean;
	toolResults: Map<string, ToolResultMessage>;
	pending?: ReadonlySet<string>;
	partials?: Map<string, string>;
	isLast?: boolean;
	index?: number;
	justUpdated?: boolean; // compaction completed this render — flash the summary block
	canMutate?: boolean;
	onOpenPeer?: (peer: Peer) => void;
	onEditMessage?: (i: number) => void;
	editing?: boolean;
	onSaveEdit?: (i: number, text: string) => void;
	onCancelEdit?: () => void;
	dimmed?: boolean;
	onRetry?: () => void;
	onRetryNow?: () => void;
	onCancelRetry?: () => void;
	retryState?: any;
	onOpenFile?: (path: string) => void;
	onContinue?: () => void;
	}) {
	const { message } = props;
	if (message.role === "user") {
		if ((message as any).isCompactionSummary) {
			// compaction summary (pi CompactionEntry parity): rendered as a subdued
			// COLLAPSIBLE context block, NOT as a user bubble — it is synthetic
			// history covering the folded-away older turns (the recent turns below it
			// are the verbatim tail). Collapsed by default — the giant summary text
			// at the top of every reload was overwhelming (user report 2026-10-23).
			const text = textOf((message as UserMessage).content).replace(/^## Conversation summary \(auto-compacted\)\n\n?/, "");
			return (
				<div class="pw-msg-row">
					<details class={"pw-compact-note" + (props.justUpdated ? " pw-compact-fresh" : "")} open={props.justUpdated || undefined}>
						<summary class="pw-compact-head">⤓ compacted context — older messages summarized here · recent turns kept below (click to view)</summary>
						<div class="pw-compact-body">{text}</div>
					</details>
				</div>
			);
		}
		return <UserBubble message={message as UserMessage} onOpenFile={props.onOpenFile} index={props.index} canMutate={props.canMutate} onEditMessage={props.onEditMessage} editing={props.editing} onSaveEdit={props.onSaveEdit} onCancelEdit={props.onCancelEdit} dimmed={props.dimmed} />;
	}
	if (message.role === "assistant")
	 return (
	  <AssistantBubble
	  message={message as AssistantMessage}
	  streaming={!!props.streaming}
	  toolResults={props.toolResults}
	  pending={props.pending}
	  partials={props.partials}
	  isLast={props.isLast}
	  onRetry={props.onRetry}
	  onRetryNow={props.onRetryNow}
	  onCancelRetry={props.onCancelRetry}
	  retryState={props.retryState}
	  dimmed={props.dimmed}
	  onOpenPeer={props.onOpenPeer}
	  onContinue={props.onContinue}
	 />
	);
	if (message.role === "system-notification") return <NotificationLine message={message as SystemNotificationMessage} />;
	// toolResult messages render inline inside their assistant toolCall row
	return null;
}

// Markdown memo (grok P1 review): every setTick re-rendered ALL history through
// marked+hljs+DOMPurify. Texts are immutable once final → cache by exact string.
const mdCache = new Map<string, string>();
const MD_CACHE_MAX = 500;
function renderMarkdownCached(text: string): string {
	const hit = mdCache.get(text);
	if (hit !== undefined) return hit;
	const html = renderMarkdown(text);
	if (mdCache.size >= MD_CACHE_MAX) mdCache.clear(); // simple reset, avoids LRU bookkeeping
	mdCache.set(text, html);
	return html;
}

// ----------------------------------------------------------------------------
// Composer pills (arena pattern, sonnet-5-high design round): pills live INSIDE
// the composer row, next to Send. The effort control is a native <select>
// styled to BE the pill — real color, never transparent (transparent color
// makes the opened dropdown options invisible on Windows Chrome).
// ----------------------------------------------------------------------------
function ModelPill({ model, onPickModel }: { model?: any; onPickModel: () => void }) {
	// mobile (user request 2026-10-24): hide the "provider/" prefix — narrow
	// screens show just the model name ("glm-5.3-flash", not "z-ai/glm-5.3-flash");
	// the tooltip + the picker keep the full id. CSS hides pw-pill-provider <48rem.
	const id = String(model?.id || "");
	const slash = id.indexOf("/");
	return (
		<button
			type="button"
			class="pw-pill"
			title={model ? `${model.id} — change model` : "Change model"}
			aria-haspopup="dialog"
			onClick={onPickModel}
		>
			<span class="pw-pill-text">
				{slash > 0 && <span class="pw-pill-provider" aria-hidden="true">{id.slice(0, slash + 1)}</span>}
				{slash > 0 ? id.slice(slash + 1) : (id || "model")}
			</span>
			<span class="pw-pill-caret" aria-hidden="true" />
		</button>
	);
}

function EffortPill({ agent }: { agent: Agent }) {
	const [, setTick] = useState(0);
	const levels = supportedThinkingLevels(agent.state.model);
	const level = clampThinkingLevelForModel(agent.state.model, agent.state.thinkingLevel);
	const setLevel = (v: string) => {
		agent.state.thinkingLevel = v as any;
		(agent as any).setThinkingLevel?.(v as any); // server-side agent: propagate to the hub
		try {
			localStorage.setItem("pi.lastThinkingLevel", v);
		} catch {
			/* quota */
		}
		// broadcast so the Settings dialog stays in sync (no agent event fires)
		window.dispatchEvent(new CustomEvent("pi-agent-state-changed"));
		setTick((t) => t + 1);
	};
	return (
		<label class="pw-pill pw-pill-select" title="Reasoning effort">
			{/* user request 2026-10-28: the lamp instead of the word "effort" — the select
			    keeps its aria-label, the label keeps a tooltip for what the glyph means */}
			<span class="pw-pill-label" aria-hidden="true">💡</span>
			<select
				class="pw-pill-select-el"
				value={level}
				aria-label="Reasoning effort"
				onChange={(e) => setLevel((e.target as HTMLSelectElement).value)}
			>
				{levels.map((l) => (
					<option key={l} value={l}>{l}</option>
				))}
			</select>
		</label>
	);
}

// ----------------------------------------------------------------------------
// Usage bar (under the chat area — user request): context-window % + totals
// ----------------------------------------------------------------------------
/** Context estimate for the stats bar. Provider usage shapes differ (openai-style
 *  `input` already includes cached tokens; anthropic-style splits them), so prefer
 *  `usage.totalTokens` when present, else the 4-way sum. Labeled "last-call"
 *  context — a next-call estimate isn't portable across providers (grok p5). */
function contextUsage(messages: any[], model: any): { pct: number; used: number; total: number; split: string } | null {
	const total = model?.contextWindow;
	if (!total) return null;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m?.role === "assistant" && m.usage) {
			const u = m.usage;
			const used = u.totalTokens > 0 ? u.totalTokens : (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) + (u.output || 0);
			if (used <= 0) continue;
			const split = `in ${formatTokenCount(u.input || 0)} · cacheR ${formatTokenCount(u.cacheRead || 0)} · cacheW ${formatTokenCount(u.cacheWrite || 0)} · out ${formatTokenCount(u.output || 0)}`;
			return { pct: Math.min(100, (used / total) * 100), used, total, split };
		}
	}
	return null;
}

function UsageBar({ agent, canCompact, compacting, onCompact, canVersions, versionsOpen, versionsList, onToggleVersions, onSwitchVersion }: { agent: Agent; canCompact?: boolean; compacting?: boolean; onCompact?: () => void; canVersions?: boolean; versionsOpen?: boolean; versionsList?: any[] | null; onToggleVersions?: () => void; onSwitchVersion?: (vid: number) => void }) {
	const state = agent.state;
	const info = contextUsage(state.messages, state.model);
	// session totals (parity with the old renderStats footer)
	let tIn = 0, tOut = 0, tCost = 0;
	for (const m of state.messages as AssistantMessage[]) {
		if (m?.role === "assistant" && m.usage) {
			tIn += m.usage.input || 0;
			tOut += m.usage.output || 0;
			tCost += m.usage.cost?.total || 0;
		}
	}
	const hasTotals = tIn || tOut;
	const level = info ? (info.pct >= 90 ? "danger" : info.pct >= 70 ? "warn" : "ok") : "ok";
	return (
		<div class="pw-stats" data-level={level}>
			<div class="pw-stats-inner">
				<span class="pw-ctx">
					{info && (
						<span
							class="pw-ctx-pct"
							title={`Last-call tokens: ${info.split}`}
							aria-live={info.pct >= 70 ? "polite" : undefined}
						>
							{info.pct < 10 ? info.pct.toFixed(1) : info.pct.toFixed(0)}%
						</span>
					)}
					{info && " · "}
					{info && `${formatTokenCount(info.used)} / ${formatTokenCount(info.total)} tok`}
				</span>
				<span class="pw-totals">
					{hasTotals ? `↑${formatTokenCount(tIn)} ↓${formatTokenCount(tOut)}${tCost >= 0.00005 ? ` · ${tCost.toFixed(4)}` : ""}` : ""}
				</span>
				{canVersions && onToggleVersions && (
					<div class="pw-versions-anchor">
						<button type="button" class="pw-compact-btn" aria-label="Message versions" title="Versions — every inline edit saves the removed turn here; switching is lossless (the current tail is saved first)" onClick={onToggleVersions}>
							🕘 versions{versionsList && versionsList.length > 0 ? ` (${versionsList.length})` : ""}
						</button>
						{versionsOpen && (
							<div class="pw-versions-panel">
								{versionsList == null ? <div class="pw-versions-empty">loading…</div>
								: versionsList.length === 0 ? <div class="pw-versions-empty">no saved versions yet — ✎ edit a message to create one</div>
								: [...versionsList].reverse().map((v: any) => (
									<div class="pw-versions-row" key={v.vid}>
										<span class="pw-versions-meta">#{v.vid} · turn {v.turn} · {v.count} msg{v.count === 1 ? "" : "s"} · {new Date(v.at).toLocaleTimeString()} · {v.reason}{v.preview ? <span class="pw-versions-preview"> — “{v.preview}”</span> : null}</span>
										<button type="button" class="pw-versions-restore" title="Current conversation will be saved as a version before switching (lossless)" onClick={() => onSwitchVersion?.(v.vid)}>switch to</button>
									</div>
								))}
							</div>
						)}
					</div>
				)}
				{canCompact && onCompact && (
					<button type="button" class="pw-compact-btn" disabled={compacting} title="Compact — summarize older history, keep the recent tail (pi /compact parity)" onClick={onCompact}>
						{compacting ? "compacting…" : "⤓ compact"}
					</button>
				)}
			</div>
		</div>
	);
}

// ----------------------------------------------------------------------------
// ChatView
// ----------------------------------------------------------------------------
export function ChatView({ agent, retryState, onCancelRetry }: { agent: Agent; retryState?: any; onCancelRetry?: () => void }) {
	const [, setTick] = useState(0);
	const scrollRef = useRef<HTMLDivElement>(null);
	const stick = useRef(true);
	const lastTop = useRef(0);
	// DISPLAY BY USER TURN (user request 2026-10-24, tail-first sessions only):
	// the view shows the last N conversational turns (from the first user message
	// of that window down); the button reveals the previous turn — a pure VIEW
	// change when the turn is already in memory, a /range fetch when it isn't.
	// null = show everything (small sessions / full state frames — never gated).
	// Only sparse (large) sessions get the gated view.
	// N = `pi.turnWindow` (Settings → Composer → Turns visible, default 3; user request 2026-10-27 —
	// it was hardcoded to ONE turn and, worse, applied to EVERY session: a null
	// gate was resolved to "the last user turn", which gated small chats too and
	// put the ⤒ button at the first message of a one-turn session).
	// SEQ SPACE (review 2026-10-25 #4): the gate is the SEQ of a user turn,
	// never an array index — fillWindow prepends older messages (and mutates the
	// sparse envelope in place, so the "new envelope" trigger never fires again) and
	// a fully-warm reopen attaches an EMPTY window where no index exists at all.
	// Before this, the warm path rendered the whole filled window instead of one turn.
	const [displayFromSeq, setDisplayFromSeq] = useState<number | null>(null);
	const sparseSeen = useRef<any>(null);
	// PROVISIONAL GATE: a sparse attach can carry an EMPTY window (the fully-warm
	// reopen: the client fills the body from IDB afterwards). The only truthful gate
	// at that instant is "the window starts at fromSeq" — which is NOT a user choice
	// and must be re-anchored the moment the fill arrives, or the whole filled window
	// renders (the very bug review #4 fixed). A gate computed on real messages is
	// kept verbatim (it points at a user turn the user can see).
	const gateProvisional = useRef(false);
	const filledSeqRef = useRef(0);
	const messagesRef = useRef<any[]>([]);
	const [turnWindow, setTurnWindow] = useState<number>(() => turnsVisiblePref());
	// settings change → live re-gate (the gate is recomputed from the LAST turn, so
	// the user sees the effect immediately, even mid-conversation). Refs, not the
	// render values: this listener outlives the render it was created in.
	useEffect(() => {
		const onPref = () => {
			const n = turnsVisiblePref();
			setTurnWindow(n);
			if (sparseSeen.current) setDisplayFromSeq(gateSeqOfLastTurns(messagesRef.current, filledSeqRef.current, n));
		};
		window.addEventListener("pi-turn-window-changed", onPref);
		return () => window.removeEventListener("pi-turn-window-changed", onPref);
	}, []);
	// SYNC: a NEW sparse envelope (attach) gates the view to the last N turns;
	// full state frames / small chats (no sparse) clear the gate.
	useEffect(() => {
		const sp = (state as any).sparse;
		if (sp && sp !== sparseSeen.current) {
			sparseSeen.current = sp;
			const base = Number(sp.filledFrom ?? sp.fromSeq) || 0;
			gateProvisional.current = state.messages.length === 0;
			setDisplayFromSeq(gateSeqOfLastTurns(state.messages, base, turnWindow));
		} else if (!sp && sparseSeen.current) { sparseSeen.current = null; gateProvisional.current = false; setDisplayFromSeq(null); }
		// the fill landed (IDB prefix or the attach's own window) → re-anchor the
		// provisional gate to the last N turns of what is now loaded
		if (gateProvisional.current && state.messages.length > 0) {
			gateProvisional.current = false;
			setDisplayFromSeq(gateSeqOfLastTurns(state.messages, Number((state as any).sparse?.filledFrom ?? (state as any).sparse?.fromSeq) || 0, turnWindow));
		}
	});
	/** ⤒ reveal the PREVIOUS user turn: pure view change when it is already in
	 *  memory (instant); a /range fetch (user-turn aligned server-side) when it
	 *  isn't. Anchor by message IDENTITY (indices shift on prepend) and store the
	 *  gate as a SEQ, so the next prepend cannot invalidate it. */
	const expandTurns = async () => {
		const msgs = state.messages;
		const df = displayFromRef.current ?? 0;
		const prev = prevUserSeq(msgs, df - 1, filledSeq);
		if (prev != null) { setDisplayFromSeq(prev); return; }
		const anchor = msgs[df] || msgs[msgs.length - 1];
		const ok = await (agent as any).expandEarlier?.();
		if (!ok) { note("could not load earlier turns — check the server log"); return; }
		const arr = state.messages;
		const newFilled = Number((state as any).sparse?.filledFrom ?? 0) || 0;
		const anchorIdx = anchor ? arr.indexOf(anchor) : -1;
		const prev2 = prevUserSeq(arr, (anchorIdx >= 0 ? anchorIdx : arr.length) - 1, newFilled);
		setDisplayFromSeq(prev2 != null ? prev2 : newFilled);
	};
	// UI-ONLY streaming partials for running tools (never enters messages)
	const partials = useRef(new Map<string, string>());
	// attachment state lives here so composer chips AND sent-message file chips
	// can open the explorer at that file (user request)
	const [textFiles, setTextFilesState] = useState<Array<{ path: string; content: string }>>([]);
	// `hash` = the bytes are on the server (the composer then sends a hash, not base64); `data` stays as
	// the chip preview AND as the fallback when the upload did not go through
	const [images, setImagesState] = useState<ComposerImage[]>([]);
	// (neon S1) SYNCHRONOUS chip-mutation counter: the failed-send restore gate in Editor must
	// know whether chips changed after the send cleared them — without render lag. Wrapping the
	// setters funnels EVERY mutation (add/remove/clear/restore) through one bump.
	const chipsTouchedRef = useRef(0);
	const setImages = (v: StateUpdater<ComposerImage[]>) => { chipsTouchedRef.current += 1; setImagesState(v); };
	const setTextFiles = (v: StateUpdater<Array<{ path: string; content: string }>>) => { chipsTouchedRef.current += 1; setTextFilesState(v); };
	// how many attachments are still encoding/uploading — send() waits for them (see addAttachment)
	const pendingAttach = useRef(0);
	// the composer reads the CURRENT images at send time: after waiting for an in-flight attach, the
	// props it renders with are already stale, and the photo would be left behind
	const imagesRef = useRef<ComposerImage[]>([]);
	imagesRef.current = images;
	const [attachNote, setAttachNote] = useState("");
	// the open peer transcript (clicking a chip, a strip entry or the subagent tool row)
	const [peerOpen, setPeerOpen] = useState<Peer | null>(null);
	const [picker, setPicker] = useState<{ open: boolean; initialFile: string | null }>({ open: false, initialFile: null });
	// the composer's text chips, mirrored for SYNCHRONOUS reads (budget checks during a read storm
	// must see the current list, not the last render's)
	const textFilesRef = useRef(textFiles);
	textFilesRef.current = textFiles;
	// DEVICE FILE ATTACHMENTS (2026-12-22): files from the USER'S DEVICE, read as UTF-8 text in
	// the browser and attached with the EXISTING chip + inline wire format — zero server diff.
	// Budget: reserve synchronously BEFORE the async read (the addAttachment reserve-first
	// pattern, grok P1): N concurrent drops all see the same numbers, so each charges its path
	// + bytes first and releases on failure / chip removal / clear (send consumed them).
	const deviceCharges = useRef(new Map<string, { owner: symbol; bytes: number }>());
	// in-flight device reservations (a slot is charged from reservation until commit/release) —
	// the MAX_TEXT_ATTACH gate must count them SYNCHRONOUSLY or a burst of reads slips past the
	// cap and every one of them fails after the fact (6.3-astra P1)
	const deviceInFlight = useRef(0);
	// PATHS of in-flight reservations (the restore path must not delete their charges — the owner
	// Symbol check would otherwise abort the read silently) — 6.2-astra verify round
	const deviceInFlightPaths = useRef(new Set<string>());
	// which chips came from the DEVICE (vs the workspace picker) — the restore path re-charges
	// only these (6.3-astra P1: workspace files must not pollute the device budget)
	const deviceOrigin = useRef(new Set<string>());
	// origin stash from the last clear (send consumes chips; a failed-send RESTORE re-charges the
	// device chips it brings back from here) — 6.2-astra B
	const deviceLastOrigin = useRef(new Set<string>());
	const deviceSlotFull = () => textFilesRef.current.length + deviceInFlight.current >= MAX_TEXT_ATTACH;
	const deviceBudgetUsed = () => { let n = 0; for (const c of deviceCharges.current.values()) n += c.bytes; return n; };
	const releaseDevice = (path: string, owner: symbol) => {
		const c = deviceCharges.current.get(path);
		if (c && c.owner === owner) {
			deviceCharges.current.delete(path);
			deviceOrigin.current.delete(path); // a dead reservation/chip must not re-charge a later same-name workspace chip (6.2-astra B)
		}
	};
	const takenDevicePaths = () => [...deviceCharges.current.keys(), ...textFilesRef.current.map((x) => x.path)];
	/** Attach SYNTHESIZED text (a pasted-code chip): no file read, same budget + chip path.
	 *  Returns whether the chip was ACTUALLY added — the paste offer stays open on a rejection
		*  so the raw clipboard text is never swallowed (sol blocker #2). */
	const addDeviceText = (base: string, content: string): boolean => {
		const bytes = utf8Bytes(content);
		if (bytes > DEVICE_MAX || deviceBudgetUsed() + bytes > DEVICE_TOTAL_MAX) {
			note("that paste is too large to attach — device files cap at 256 KiB / 1 MiB total");
			return false;
		}
		if (deviceSlotFull()) { note(`max ${MAX_TEXT_ATTACH} text files`); return false; }
		const path = uniquePath(base, takenDevicePaths());
		deviceCharges.current.set(path, { owner: Symbol(path), bytes });
		deviceOrigin.current.add(path);
		deviceInFlight.current += 1; // the slot is charged NOW — a same-batch burst sees it
		setTextFiles((prev) => {
			// the slot hands over to the chip INSIDE the updater (6.2-astra #3): decrementing in a
			// finally would free it before textFilesRef refreshes, so two same-tick calls could both
			// pass the gate while the second chip is silently dropped
			deviceInFlight.current -= 1;
			if (prev.length >= MAX_TEXT_ATTACH) { deviceCharges.current.delete(path); return prev; }
			return [...prev, { path, content }];
		});
		return true;
	};
	/** Synchronous gates + reservation for ONE device file. Returns false (with a note) when
	 *  rejected, so the caller can keep the native paste instead of swallowing it (sol #2). */
	const acceptDeviceFile = (file: File): boolean => {
		if (!file || !file.size) { note("that file is empty"); return false; }
		// IMAGE BRANCH (2026-12-22 user report: "attaching image is not working" — 📎 → This device
		// routed EVERY pick through the device-TEXT gates, and isDeviceTextCandidate can never
		// accept image/*, so a picked photo died with "does not look like text" while paste,
		// drag-drop and the workspace picker all still attached images fine). Route images into
		// the SAME funnel those use: encodeForModel + /media upload + chip. The image cap and
		// send barrier are owned by addAttachment itself.
		if (file.type.startsWith("image/")) { void addAttachment(file.name || "device-image", { blob: file }); return true; }
		if (file.size > DEVICE_MAX) { note(`"${file.name}" is over 256 KiB — device files inline into the prompt, keep them small`); return false; }
		if (!isDeviceTextCandidate(file)) { note(`"${file.name}" does not look like text — supported: code, md, json, csv, log, …`); return false; }
		if (deviceSlotFull()) { note(`max ${MAX_TEXT_ATTACH} text files`); return false; }
		if (deviceBudgetUsed() + file.size > DEVICE_TOTAL_MAX) { note("device attachments are capped at 1 MiB total — remove one first"); return false; }
		const path = uniquePath(deviceName(file.name), takenDevicePaths());
		const owner = Symbol(path);
		deviceCharges.current.set(path, { owner, bytes: file.size });
		deviceOrigin.current.add(path);
		deviceInFlight.current += 1;
		deviceInFlightPaths.current.add(path);
		pendingAttach.current += 1; // join the SAME send barrier as images (a fast Send must wait)
		const release = () => releaseDevice(path, owner);
		readDeviceText(file).then(({ content }) => {
			const charge = deviceCharges.current.get(path);
			if (!charge || charge.owner !== owner) return; // removed/reset while reading
			setTextFiles((prev) => {
				if (prev.length >= MAX_TEXT_ATTACH) { note(`max ${MAX_TEXT_ATTACH} text files`); release(); return prev; }
				return [...prev, { path, content }];
			});
		}).catch((err: any) => { release(); note(err?.message || "could not read that file"); })
			.finally(() => {
				pendingAttach.current -= 1;
				deviceInFlight.current -= 1;
				deviceInFlightPaths.current.delete(path);
			});
		return true;
	};
	const addDeviceFiles = (files: File[]) => { for (const f of files) acceptDeviceFile(f); };
	/** Chip removal MUST release its budget charge (sol blocker #1): without this, four removed
	 *  256 KiB chips would still own their 1 MiB and every later attach would be refused. */
	const removeTextFile = (p: string) => {
		deviceCharges.current.delete(p);
		deviceOrigin.current.delete(p);
		setTextFiles((prev) => prev.filter((x) => x.path !== p));
	};
	// the composer reads this state at send time via props; the offer is ONLY cleared deliberately
	// (accepted action, ✕, a newer paste, an accepted send) — never by a timer, so intercepted
	// clipboard text is never silently lost (astra B2-1)
	const [pasteOffer, setPasteOffer] = useState<{ raw: string; content: string; lang: string; cleanup: boolean } | null>(null);
	// FILE DROP on the whole chat column: highlight only file drags, depth-counted (child
	// enter/leave must not flicker), preventDefault on dragover AND drop — a missed default makes
	// the BROWSER NAVIGATE to the dropped file. Images → the image funnel, rest → device text.
	const dropDepth = useRef(0);
	const [dragOver, setDragOver] = useState(false);
	const dragIsFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
	const onDragEnterRow = (e: DragEvent) => { if (!dragIsFiles(e)) return; e.preventDefault(); if (++dropDepth.current === 1) setDragOver(true); };
	const onDragLeaveRow = () => { if (dropDepth.current && --dropDepth.current === 0) setDragOver(false); };
	const onDragOverRow = (e: DragEvent) => { if (dragIsFiles(e)) e.preventDefault(); };
	const onDropRow = (e: DragEvent) => {
		if (!dragIsFiles(e)) return;
		e.preventDefault(); e.stopPropagation();
		dropDepth.current = 0; setDragOver(false);
		const files = Array.from(e.dataTransfer?.files ?? []);
		const imgs = files.filter((f) => f.type.startsWith("image/"));
		const rest = files.filter((f) => !f.type.startsWith("image/"));
		for (const f of imgs) void addAttachment(f.name || "dropped-image", { blob: f });
		if (rest.length) addDeviceFiles(rest);
	};
	// LENGTH-STOP CONTINUE: a small follow-up prompt that does NOT touch the draft/attachments.
	// Latched against double-clicks; the latch EXPIRES on its own (a hung prompt must not lock
	// the button out, a late completion must not clear a newer latch).
	const continuingUntil = useRef(0);
	const continueRun = () => {
		if ((agent as any).state?.isStreaming) return; // a run is live — nothing to continue (sol #6)
		if (Date.now() < continuingUntil.current) return;
		// the latch EXPIRES on its own — a hung/slow prompt must not lock Continue out forever, and
		// a late completion must not clear a NEWER latch (sol #6)
		continuingUntil.current = Date.now() + 5000;
		note("↻ continue — asking the model for the answer");
		try {
			void Promise.resolve(agent.prompt("Continue — answer now."))
				.catch((err: any) => note(err?.message || "continue failed"));
		} catch (err: any) { // a SYNCHRONOUS throw bypasses .catch (sol #6)
			continuingUntil.current = 0;
			note(err?.message || "continue failed");
		}
	};
	// terminal dock state (panel itself is src/ui/terminal.tsx; opened from the
	// header button or a bash tool row's "↗ terminal")
	const [termOpen, setTermOpen] = useState(false);
	const [termCmd, setTermCmd] = useState<string | null>(null);
	// steering: a message sent mid-run, held server-side until the current
	// thinking/toolcall completes. Rendered as a pending chip above the composer
	// with ✎ edit (pull back into the composer) and ✕ cancel.
	const [steerDraft, setSteerDraft] = useState<{ text: string; seq: number } | null>(null);
	const steerSeq = useRef(0);
	const pendingSteer = (agent as any).pendingPrompt as { text: string; images?: any[]; queuedAt?: number } | null;
	const editSteer = () => {
		if (!pendingSteer) return;
		// revert the pending message into the composer: text pre-fills, inline
		// images re-attach; the hub drops its copy (cancelSteering)
		steerSeq.current += 1;
		setSteerDraft({ text: pendingSteer.text || "", seq: steerSeq.current });
		const steerImages = pendingSteer.images;
		if (steerImages && steerImages.length) {
			// the pending steer's images come back through a state frame, i.e. REDACTED (hash only) —
			// fetch the bytes back so the composer can send them again (async: fills in place)
			void (async () => {
				try {
					const filled = await hydrateImageParts(steerImages.filter((im: any) => im?.type === "image"), currentSessionId(agent));
					let k = 0;
					for (const im of filled) {
						if (!im?.data || !im?.mimeType) continue;
						k += 1;
						// the hash travels along: the bytes are on the server already, so nothing is re-encoded
						await addAttachment(`steered-${k}`, { base64: im.data, mimeType: im.mimeType, hash: im.hash, bytes: im.bytes }, { encode: false });
					}
				} catch { /* offline: the text still comes back */ }
			})();
		}
		(agent as any).cancelSteering?.();
	};
	const cancelSteer = () => {
		(agent as any).cancelSteering?.();
	};
	// compact (pi /compact parity): summarize older history, keep the recent tail
	const [compacting, setCompacting] = useState(false);
	const compact = async () => {
		if (compacting || (agent as any).serverSide !== true) return;
		setCompacting(true);
		setCompactDone(false);
		try {
			const r = await (agent as any).compact(20000);
			if (!r?.ok) throw new Error(r?.reason || r?.error || "compact failed");
			compactSettled.current = true;
			setCompactDone(true);
			note(`⤓ compacted — ${r.summarized} messages summarized, ${r.kept} kept · summary ~${Math.round((r.summaryChars || 0) / 4).toLocaleString()} tokens — the compacted-context block at the top was UPDATED${r.backupPath ? " · pre-compact backup saved" : ""}`);
			setTimeout(() => setCompactDone(false), 12000); // success banner auto-hides
		} catch (err: any) {
			note(err?.message || String(err));
		} finally {
			setCompacting(false);
		}
	};
	// edit-with-versions (user design 2026-10-23, llama.cpp-webui parity):
	// ✎ = INLINE edit of the bubble — PURELY LOCAL (no server call, no version,
	// no refresh). The version delta is captured only when a DIFFERENT text is
	// saved ("save & resend"), server-side via edit-commit.
	// EDIT TARGET (astra chat review F01, P0): anchored by ABSOLUTE seq, not the array index — a
	// backfill prepend (⤒ expand, attach) shifts every index while the editor is open, and an
	// index anchor would save the edit into a DIFFERENT user turn (same role ⇒ passes the guard).
	// The index is re-derived every render from the CURRENT window start.
	const [editingSeq, setEditingSeq] = useState<number | null>(null);
	const editSidRef = useRef<string | null>((agent as any).currentSessionId ?? null);
	// (astra chat review F02, P0): ownership token for composer attachment work — ChatView is
	// NOT remounted on a session switch (no key in main.tsx), so a swapped agent prop must
	// clear the chips AND the in-flight accounting, or the old session's image lands in the
	// new composer and send() attaches it to the WRONG transcript.
	const attachOwnerRef = useRef<any>(null);
	useEffect(() => {
		const sid = (agent as any).currentSessionId ?? null;
		if (editSidRef.current !== sid) { editSidRef.current = sid; setEditingSeq(null); } // session switch cancels a pending inline edit
		if (attachOwnerRef.current !== agent) {
			attachOwnerRef.current = agent;
			pendingAttach.current = 0;
			setImages([]);
			setTextFiles([]);
		}
	});
	const saveEdit = async (i: number, text: string) => {
	 // i arrives from the RENDER (which re-derives the index from editingSeq below) — never
	 // trust a stale index captured when the editor opened (F01: prepends shift the array)
	 const msgs = agent.state.messages as any[];
	 const m = msgs[i];
	 const orig = typeof m?.content === "string" ? m.content : (m?.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
	 if (!m || m.role !== "user") { setEditingSeq(null); return; }
	 if (text.trim() === String(orig).trim()) { setEditingSeq(null); return; } // unchanged → no version (user design)
	 setEditingSeq(null); // close the editor IMMEDIATELY — the reply must never
	 // gate the UI (hub.prompt resolves at run end; the old await left the editor
	 // open + the region dimmed while the response streamed invisibly)
	 try {
	  // TAIL-FIRST (2026-10-24): the client array index is window-relative — the
	  // server's editCommit wants the ABSOLUTE seq. Use sparse.filledFrom (NOT the
	  // attach-time fromSeq — grok review 01a16a54 #2: fromSeq froze at attach and
	  // pointed edits at the wrong turn after any expand; filledFrom advances in
	  // lockstep with fromSeq on every prepend).
	  const fromSeq = Number((agent.state as any).sparse?.filledFrom ?? (agent.state as any).sparse?.fromSeq) || 0;
	  const r = await (agent as any).editCommit(i + fromSeq, text);
	  if (!r?.ok) throw new Error(r?.reason || r?.error || "edit failed");
	  note(`✎ saved — the old turn was parked as version #${r.version?.vid ?? "?"} (🕘 picker); the edited message is on its way`);
	  forceStick(); // the response streams at the bottom — follow it
	  window.dispatchEvent(new CustomEvent("pi-composer-focus")); // focus returns to the composer after save
	 } catch (err: any) {
	  note(err?.message || String(err));
	 }
	};
	const attachNoteTimer = useRef<any>(null);
	const note = (msg: string) => {
		setAttachNote(msg);
		clearTimeout(attachNoteTimer.current);
		attachNoteTimer.current = setTimeout(() => setAttachNote(""), 3000);
	};
	// hub NOTE frames (e.g. "N image(s) are no longer on the server — re-attach them to resend"):
	// the agent forwards them, the composer chip shows them. Without this a hash-only image that the
	// server cannot resolve would fail silently (review report.md M1, 2026-10-27).
	useEffect(() => {
		const a = agent as any;
		if (!a || typeof a !== "object") return;
		a.onNote = (m: string) => note(m);
		return () => { try { delete a.onNote; } catch { /* frozen */ } };
	}, [agent]);
	/**
	 * ONE funnel for every attachment (paste · picker · forwarded import · steer recall): apply the
	 * image policy, upload the bytes, keep the content address. `encode: false` is for images that
	 * already exist on the server (a recalled steer carries its hash) — never re-encode those.
	 * A failed upload keeps the base64, so a slow or older server degrades to the inline path.
	 */
	const addAttachment = async (name: string, src: { base64?: string; blob?: Blob; hash?: string; bytes?: number; mimeType?: string }, opts: { encode?: boolean } = {}) => {
		const { encode = true } = opts;
		let mimeType = src.mimeType || src.blob?.type || "image/png";
		// RESERVE THE SLOT SYNCHRONOUSLY (grok pre-restart review 2026-10-31, P1): the cap used to be
		// checked after the awaits, so N concurrent pastes all saw `prev.length === 0` and — past the cap —
		// every one of them failed, attaching nothing. Reserve first, release in `finally`.
		if (imagesRef.current.length + pendingAttach.current >= MAX_IMAGE_ATTACH) {
			note(`max ${MAX_IMAGE_ATTACH} images`);
			return;
		}
		// a paste encodes + uploads asynchronously: count it as in flight so a fast Send can WAIT for it
		// instead of silently dropping the photo, and so the cap counts it (grok review 2026-10-28)
		pendingAttach.current += 1;
		// (F02) the chip must land in the session the attach STARTED in: encode → upload → base64
		// are three awaits — a switch in between would file the chip (and its send attachment)
		// into the NEXT session's composer. The session-switch effect clears pendingAttach, so a
		// stale finally must not pull it negative either.
		const ownerAtStart = attachOwnerRef.current;
		try {
			let blob: Blob | null = src.blob ?? (src.base64 ? base64ToBlob(src.base64, mimeType) : null);
			let noteText: string | null = null;
			let bytes = src.bytes ?? blob?.size ?? 0;
			if (blob && encode) {
				const enc = await encodeForModel(blob);
				blob = enc.blob;
				mimeType = enc.mimeType;
				bytes = enc.bytes;
				if (enc.note) noteText = enc.note;
			}
			let hash = src.hash;
			if (blob && !hash) {
				const up = await uploadImage(blob, mimeType, currentSessionId(agent));
				if (up) { hash = up.hash; bytes = up.bytes; mimeType = up.mimeType || mimeType; }
			}
			const data = blob ? await blobToBase64(blob) : (src.base64 || "");
			if (!data && !hash) { note("could not read that image"); return; }
			if (attachOwnerRef.current !== ownerAtStart) return; // switched sessions mid-attach — the chip belongs to the old one
			let full = false;
			setImages((prev) => {
				if (prev.length + pendingAttach.current > MAX_IMAGE_ATTACH) { full = true; return prev; }
				return [...prev, { name, mimeType, data, preview: data ? `data:${mimeType};base64,${data}` : "", hash, bytes }];
			});
			if (full) note(`max ${MAX_IMAGE_ATTACH} images`);
			if (noteText) note(`image: ${noteText}`);
		} catch (err: any) {
			note(`could not attach that image (${err?.message || "unknown"})`);
		} finally {
			pendingAttach.current = Math.max(0, pendingAttach.current - 1); // clamp: the switch effect may already have zeroed it
		}
	};

	const addPicked = (f: PickedFile) => {
		if (f.kind === "image") {
			void addAttachment(f.name, { base64: f.base64 || "", mimeType: f.mimeType || "image/png" });
		} else {
			setTextFiles((prev) => {
				if (prev.some((x) => x.path === f.path)) {
					note("already attached");
					return prev;
				}
				if (prev.length >= MAX_TEXT_ATTACH) {
					note(`max ${MAX_TEXT_ATTACH} text files`);
					return prev;
				}
				return [...prev, { path: f.path, content: f.content || "" }];
			});
		}
	};
	const openFileViewer = (path: string) => setPicker({ open: true, initialFile: path });

	useEffect(() => {
		// agent identity changed (session switch/load): reset all UI-only state
		partials.current.clear();
		stick.current = true;
		lastTop.current = 0;
		return agent.subscribe((ev: any) => {
			if (ev.type === "tool_execution_update") {
				// replace-not-concat: partialResult is a cumulative snapshot
				partials.current.set(ev.toolCallId, textOf(ev.partialResult?.content).slice(0, PARTIAL_STORE_MAX));
			} else if (ev.type === "tool_execution_end") {
				partials.current.delete(ev.toolCallId);
			} else if (ev.type === "agent_end") {
				partials.current.clear(); // kill/error paths can skip tool_execution_end
			}
			setTick((t) => t + 1);
		});
	}, [agent]);

	useEffect(() => {
		// header button / tool-row "↗ terminal" → toggle or open+run (decoupled
		// via a window event so main.tsx's header needs no ChatView handle)
		const onTerm = (e: Event) => {
			const cmd = (e as CustomEvent).detail;
			if (typeof cmd === "string" && cmd.trim()) {
				setTermCmd(cmd);
				setTermOpen(true);
			} else {
				setTermOpen((o) => !o);
			}
		};
		window.addEventListener("pi-term-open", onTerm);
		return () => window.removeEventListener("pi-term-open", onTerm);
	}, []);

	// auto-scroll: stick unless the user scrolled up (direction + distance)
	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (el && stick.current) el.scrollTop = el.scrollHeight;
	});

	const onScroll = () => {
		const el = scrollRef.current;
		if (!el) return;
		const top = el.scrollTop;
		const distance = el.scrollHeight - top - el.clientHeight;
		if (distance < 10) stick.current = true;
		lastTop.current = top;
	};
	// grok P1 review: unstick on USER intent immediately — programmatic
	// scrollTop (layout effect) fires onScroll and would re-stick, rubber-banding
	// the user against the bottom during fast streams.
	const unstick = () => {
		stick.current = false;
	};
	const forceStick = () => {
		stick.current = true;
		const el = scrollRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	};

	// session open → land at the BOTTOM (latest message), even for very long
	// transcripts. Heights keep changing as markdown/code blocks lay out, so
	// stick several times over the first second (user report: long sessions
	// "sometimes go to top" when clicked).
	useEffect(() => {
		const onOpen = () => {
			forceStick();
			requestAnimationFrame(() => forceStick());
			setTimeout(forceStick, 250);
			setTimeout(forceStick, 800);
		};
		window.addEventListener("pi-chat-scroll-bottom", onOpen);
		return () => window.removeEventListener("pi-chat-scroll-bottom", onOpen);
	}, []);

	// 401 flow (plan §2.1): bad/missing key → surface an inline prompt once the
	// run settles; the next turn picks the new key up via getApiKey.
	useEffect(() => {
		return agent.subscribe((ev: any) => {
			if (ev.type !== "agent_end") return;
			if ((agent as any).serverSide) return; // server path: keys live in .pi/auth.json — the error chrome already shows the failure
			// isStreaming is still true DURING agent_end listeners (finishRun flips it
			// after they settle) — inspect state only after idle
			agent.waitForIdle().then(async () => {
				if (agent.state.isStreaming) return;
				const msgs = agent.state.messages as AssistantMessage[];
				for (let i = msgs.length - 1; i >= 0; i--) {
					const m = msgs[i] as AssistantMessage;
					if (m.role !== "assistant") continue;
					if (m.stopReason === "error" && looksLikeAuthError(m.errorMessage)) {
						const provider = agent.state.model?.provider;
						if (!provider) break;
						const entered = window.prompt(
							`LLM rejected the API key for "${provider}"\n\n${m.errorMessage || "Unauthorized"}\n\nEnter a new API key (stored locally in your browser):`,
						);
						if (entered?.trim()) {
							try {
								await getAppStorage().providerKeys.set(provider, entered.trim());
								console.info("[chat] replacement key stored for", provider);
							} catch (err) {
								console.warn("[chat] key store failed:", err);
							}
						}
					}
					break; // only inspect the LAST assistant message
				}
			});
		});
	}, [agent]);

	const retry = () => {
		if (agent.state.isStreaming) return;
		// HUB-side retry (2026-10-23, user request): drop the 429/error message and
		// CONTINUE the same transcript at the failure point. This used to run here in
		// the browser: it took the last user text and called prompt(), which appended
		// a SECOND user message — and since a server-side session's transcript lives
		// on the server, the local repair only touched a mirror the server never saw.
		// One op, one owner: the hub (see hub.retry).
		const anyAgent = agent as any;
		if (typeof anyAgent.retry === "function") {
			void anyAgent.retry()
				.then((r: any) => { if (r && r.ok === false) note(r.reason || "nothing to retry"); })
				.catch((err: any) => note(err?.message || String(err)));
			forceStick();
			return;
		}
		// local (?local=1) in-browser loop has no hub: same semantics client-side —
		// drop the trailing failure artifacts, repair a half-finished tool call, then
		// continue the transcript (pi's Agent exposes continue() here too); if the
		// tail cannot be continued, re-send the user turn (removed first, so it is
		// never duplicated).
		const msgs = agent.state.messages as any[];
		for (;;) {
			const last = msgs[msgs.length - 1];
			if (!last) break;
			const failedAssistant = last.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted");
			const orphanResult = last.role === "toolResult" && !msgs.slice(0, -1).some((m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((p: any) => p.type === "toolCall" && p.id === last.toolCallId));
			if (!failedAssistant && !orphanResult) break;
			msgs.pop();
		}
		for (let i = msgs.length - 1; i >= 0; i--) {
			const m = msgs[i] as AssistantMessage;
			if (m.role !== "assistant") continue;
			if (!Array.isArray(m.content)) break;
			const trIds = new Set(msgs.filter((x) => x.role === "toolResult").map((x) => (x as any).toolCallId));
			const filtered = m.content.filter((p) => p.type !== "toolCall" || trIds.has((p as ToolCall).id));
			if (filtered.length !== m.content.length) {
				msgs[i] = { ...m, content: filtered.length > 0 ? filtered : [{ type: "text", text: "(tool call interrupted by error)" }] };
			}
			break; // only the last assistant message
		}
		const tail = msgs[msgs.length - 1];
		if (tail && (tail.role === "user" || tail.role === "toolResult")) {
			void (agent.continue() as Promise<void>).catch((err: any) => console.error("[chat] retry failed:", err));
			forceStick();
			return;
		}
		let uIdx = -1;
		for (let i = msgs.length - 1; i >= 0; i--) {
			if (msgs[i].role === "user") {
				uIdx = i;
				break;
			}
		}
		if (uIdx < 0) return;
		const u = msgs[uIdx] as UserMessage;
		const text = textOf(u.content);
		if (!text) return;
		const rawImgs = (Array.isArray(u.content) ? u.content.filter((b: any) => b?.type === "image") : []) as any[];
		agent.state.messages = msgs.slice(0, uIdx);
		// the transcript is redacted on egress (plan §2.2b): a hash-only image part must be hydrated
		// from the media route before the model can see it again — the server DROPS image parts that
		// have no `data`, so a silent retry would send a text-only turn.
		void (async () => {
			try {
				// a server-side agent takes the hashes as they are (the hub hydrates them from its media store);
				// a browser-local one needs bytes, so only THAT path fetches them back through the media route
				const imgs = !rawImgs.length ? [] : (agent as any).serverSide
					? rawImgs.map((im: any) => (im?.hash ? { type: "image", mimeType: im.mimeType, hash: im.hash } : im))
					: await hydrateImageParts(rawImgs, currentSessionId(agent));
				const sendable = imgs.filter((im: any) => im?.hash || (typeof im?.data === "string" && im.data));
				if (rawImgs.length && !sendable.length) console.warn(`[chat] retry: could not reload ${rawImgs.length} image(s) — sending text only`);
				await (sendable.length ? agent.prompt(text, sendable) : agent.prompt(text));
			} catch (err: any) { console.error("[chat] retry failed:", err); }
		})();
		forceStick();
	};

	const state = agent.state;
	// derived PER RENDER from the gate seq (see the gate comment above) — the seq
	// survives every prefix fill, the index never did
	const filledSeq = Number((state as any).sparse?.filledFrom ?? (state as any).sparse?.fromSeq) || 0;
	// (F01) the edit target re-derives its index from the CURRENT window start every render —
	// a prepend while the editor is open shifts the row, and this keeps the divider/dim/editing
	// markers AND the eventual save on the right message (an index captured at open would not)
	const editingIdx = editingSeq == null ? null : editingSeq - filledSeq;
	filledSeqRef.current = filledSeq;
	messagesRef.current = state.messages;
	// resolveGateSeq re-anchors the fallback an empty-window attach had to use (see
	// lib/display-gate.mjs) — that is what makes a fully-warm reopen show the last
	// N turns instead of the whole filled window. A null gate stays null: small
	// chats are never gated.
	const gateSeq = resolveGateSeq(displayFromSeq, filledSeq, state.messages, turnWindow);
	const displayFrom = gateIndex(gateSeq, filledSeq, state.messages.length);
	// hidden = messages the loaded window is holding back; earlier = messages the
	// server still has (not fetched yet) — the button is truthful about both.
	const hiddenMsgs = (displayFrom || 0) + filledSeq;
	// debuggable from the console (like __PI_PROVIDERS/__app): what the display gate
	// decided this render — `__piGate.turnWindow` is the settings value in effect
	(window as any).__piGate = { gateSeq, displayFrom, filledSeq, len: state.messages.length, turnWindow, provisional: gateProvisional.current };
	const displayFromRef = useRef<number | null>(null);
	displayFromRef.current = displayFrom;
	// ---------------------------------------------------------------------------
	// FIND IN CONVERSATION (user request 2026-10-28) — server-side whole-session search
	// ---------------------------------------------------------------------------
	// The browser holds a tail-first WINDOW plus the display gate, so an in-page find
	// would lie. `GET /api/agent/session/:id/search` scans the array `/range` serves from
	// and returns seq-keyed hits with 1–2 lines of context. Rules (grok review 2026-10-28):
	//  - every hit is addressed by SEQ (a prefetch PREPENDS the array — indices rot)
	//  - a hit inside the live window is highlighted IN PLACE (row outline, details opened)
	//  - a hit outside it opens a read-only PEEK; the window/gate are NEVER re-windowed
	//    (prepending up to a far hit would mount hundreds of markdown blocks)
	//  - <mark> lives only in the result list — markdown input is never rewritten
	const [findOpen, setFindOpen] = useState(false);
	const [findQ, setFindQ] = useState("");
	const [findHits, setFindHits] = useState<FindHit[]>([]);
	const [findIndex, setFindIndex] = useState(0);
	const [findMeta, setFindMeta] = useState<FindMeta>({ source: null, messageCount: 0, scanned: 0, truncated: false, dirty: false, searching: false, error: null });
	const [highlightSeq, setHighlightSeq] = useState<number | null>(null);
	const [peek, setPeek] = useState<{ hitSeq: number; turn: number; role: string; fromSeq: number; toSeq: number; messages: any[]; source: "memory" | "server" } | null>(null);
	const findGen = useRef<number | null>(null); // rewriteSeq the hit list is as-of
	const findSrc = useRef<string | null>(null); // "live" | "jsonl"
	const findAbort = useRef<AbortController | null>(null);
	const findOpenRef = useRef(false);
	const peekRef = useRef<any>(null);
	const peekScrollRef = useRef<HTMLDivElement>(null);
	findOpenRef.current = findOpen;
	peekRef.current = peek;
	const hitSeqSet = useMemo(() => new Set(findOpen ? findHits.map((h) => h.seq) : []), [findOpen, findHits]);
	// the peek window is self-contained (the server aligns it to the user turn, so an
	// assistant toolCall and its toolResult live in the same slice) — its OWN result map
	// keeps tool rows from rendering as "queued" when the row came from the server
	const peekToolResults = useMemo(() => {
		const map = new Map<string, ToolResultMessage>();
		for (const m of (peek?.messages || []) as any[]) if (m?.role === "toolResult") map.set(m.toolCallId, m);
		return map;
	}, [peek]);

	const runFind = async (q: string) => {
		const sid = (agent as any).currentSessionId || currentSessionId(agent);
		if (!sid) { setFindMeta((m) => ({ ...m, searching: false, error: "no session yet" })); return; }
		findAbort.current?.abort();
		const ac = new AbortController();
		findAbort.current = ac;
		setFindMeta((m) => ({ ...m, searching: true, error: null }));
		try {
			const r = await fetch(`/api/agent/session/${encodeURIComponent(sid)}/search?q=${encodeURIComponent(q)}`, { signal: ac.signal });
			const j = await r.json().catch(() => null);
			if (ac.signal.aborted) return;
			if (!r.ok || !j) throw new Error(j?.error || `search failed (${r.status})`);
			setFindHits(j.hits || []);
			setFindIndex(0);
			findGen.current = typeof j.rewriteSeq === "number" ? j.rewriteSeq : null;
			findSrc.current = j.source || null;
			setFindMeta({ source: j.source || null, messageCount: j.messageCount || 0, scanned: j.scanned || 0, truncated: !!j.truncated, dirty: false, searching: false, error: null });
		} catch (err: any) {
			if (ac.signal.aborted) return;
			setFindHits([]);
			setFindMeta((m) => ({ ...m, searching: false, error: String(err?.message || err) }));
		}
	};
	// QUERY HANDLER (imperative debounce, no effect): the search fires from the input
	// event itself — a deps-array effect silently did not re-run in the live app, and this
	// is both simpler to reason about and impossible to miss (grok: 300ms debounce)
	const findTimer = useRef<any>(null);
	const onFindQuery = (q: string) => {
		setFindQ(q);
		clearTimeout(findTimer.current);
		const t = q.trim();
		if (!t) {
			// CLEARING MUST CANCEL (copilot review 2026-10-31): the request already in flight would
			// otherwise resolve later and repopulate `findHits` for an empty query — a stale hit list
			// (and a stale highlight) on a box the user just emptied.
			clearTimeout(findTimer.current);
			findAbort.current?.abort();
			findAbort.current = null;
			findGen.current = null;
			findSrc.current = null;
			setFindHits([]); setFindIndex(0); setHighlightSeq(null);
			setFindMeta((m) => ({ ...m, dirty: false, searching: false, error: null }));
			return;
		}
		findTimer.current = setTimeout(() => { void runFind(t); }, 250);
	};
	// STALENESS: a rewrite (edit/retry/restore/compact) bumps the hub's rewriteSeq — the
	// seqs in the list then describe a different transcript. Appends never invalidate
	// (they land at the end), but a mirror-only scan is stale as soon as the hub attaches.
	useEffect(() => {
		if (!findOpen || !findHits.length) return;
		const sp = (state as any).sparse;
		const dirty = findSrc.current === "jsonl"
			? !!sp
			: findGen.current != null && sp && typeof sp.rewriteSeq === "number" && sp.rewriteSeq !== findGen.current;
		setFindMeta((m) => (m.dirty === dirty ? m : { ...m, dirty }));
	});
	// a session switch invalidates every hit (different transcript)
	const findSid = (agent as any).currentSessionId ?? null;
	useEffect(() => {
		findAbort.current?.abort();
		clearTimeout(findTimer.current);
		setFindQ("");
		setFindHits([]); setFindIndex(0); setHighlightSeq(null); setPeek(null); findGen.current = null; findSrc.current = null;
		setFindMeta((m) => ({ ...m, dirty: false, searching: false, error: null }));
	}, [findSid]);

	// debuggable from the console (like __piGate/__PI_PROVIDERS): the find bar's state
	(window as any).__piFind = { open: findOpen, q: findQ, hits: findHits, index: findIndex, meta: findMeta, highlightSeq, peek: peek ? { hitSeq: peek.hitSeq, fromSeq: peek.fromSeq, toSeq: peek.toSeq, source: peek.source, messages: peek.messages.length } : null };
	const closeFind = () => {
		clearTimeout(findTimer.current);
		setFindOpen(false);
		setHighlightSeq(null);
		setPeek(null);
		setFindMeta((m) => ({ ...m, dirty: false }));
	};
	const openFind = () => {
		setFindOpen(true);
		setPeek(null);
		// reopening with a query already in the box re-runs it (the imperative debounce
		// only fires on typing — reopening must not show an empty list for a filled box)
		const t = findQ.trim();
		if (t) findTimer.current = setTimeout(() => { void runFind(t); }, 0);
	};

	/** Read-only peek of a hit that is NOT visible in the transcript. Uses the loaded
	 *  array when the hit is already in memory, otherwise ONE `/range` fetch (the server
	 *  aligns the start down to the turn's user message and keeps the high end). The
	 *  fetched window is NEVER spliced into state.messages. */
	const openPeek = async (h: FindHit) => {
		setHighlightSeq(null);
		peekRef.current = null;
		const filled = filledSeqRef.current;
		const msgs = messagesRef.current || [];
		const localFrom = Math.max(0, h.turnStartSeq);
		const localTo = Math.min(Math.max(h.turnEndSeq, h.seq + 1), h.seq + 12, filled + msgs.length);
		if (localFrom >= filled && localTo > h.seq && localTo <= filled + msgs.length) {
			setPeek({ hitSeq: h.seq, turn: h.turn, role: h.role, fromSeq: localFrom, toSeq: localTo, messages: msgs.slice(localFrom - filled, localTo - filled), source: "memory" });
			return;
		}
		const r = await (agent as any).peekRange?.(h.turnStartSeq, h.seq + 12);
		if (!r) { setFindMeta((m) => ({ ...m, error: "could not load that part of the session" })); return; }
		if (r.fromSeq > h.seq || r.toSeq <= h.seq) { setFindMeta((m) => ({ ...m, error: "that message is outside the served window" })); return; }
		if (findSrc.current === "live" && findGen.current != null && r.rewriteSeq !== findGen.current) {
			setFindMeta((m) => ({ ...m, error: "the conversation changed — search again", dirty: true }));
			return;
		}
		setPeek({ hitSeq: h.seq, turn: h.turn, role: h.role, fromSeq: r.fromSeq, toSeq: r.toSeq, messages: r.messages, source: "server" });
	};

	const jumpToHit = (i: number) => {
		const h = findHits[i];
		if (!h) return;
		setFindIndex(i);
		setFindMeta((m) => ({ ...m, error: null }));
		const filled = filledSeqRef.current;
		const len = (messagesRef.current || []).length;
		const visible = h.seq >= filled && h.seq < filled + len && (displayFromRef.current == null || h.seq >= displayFromRef.current);
		if (visible) {
			setPeek(null);
			stick.current = false; // never chase the tail while the user is reading a hit
			setHighlightSeq(h.seq);
			return;
		}
		void openPeek(h);
	};
	const stepHit = (delta: number) => {
		if (!findHits.length) return;
		const n = findHits.length;
		jumpToHit(((findIndex + delta) % n + n) % n);
	};
	// open `<details>` and scroll to the highlighted row (after the DOM has it)
	useLayoutEffect(() => {
		if (highlightSeq == null) return;
		const root = scrollRef.current;
		const el = root?.querySelector(`[data-seq="${highlightSeq}"]`) as HTMLElement | null;
		if (!el) return;
		el.querySelectorAll("details").forEach((d) => { (d as HTMLDetailsElement).open = true; });
		el.scrollIntoView({ block: "center" });
	}, [highlightSeq]);
	useLayoutEffect(() => {
		if (!peek) return;
		const root = peekScrollRef.current;
		const el = root?.querySelector(`[data-seq="${peek.hitSeq}"]`) as HTMLElement | null;
		if (!el) return;
		el.querySelectorAll("details").forEach((d) => { (d as HTMLDetailsElement).open = true; });
		el.scrollIntoView({ block: "center" });
	}, [peek]);
	// Ctrl/Cmd+F opens the find bar (user request). A selection inside a text field keeps
	// the browser's native find — the app's shortcut takes over only otherwise.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "f" || e.key === "F")) {
				const t = e.target as HTMLInputElement | HTMLTextAreaElement | null;
				const inField = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || (t as any).isContentEditable);
				if (inField && t && t.selectionStart != null && t.selectionStart !== t.selectionEnd) return;
				e.preventDefault();
				openFind();
				return;
			}
			if (e.key === "Escape" && findOpenRef.current && !peekRef.current) closeFind();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, []);
	// header 🔍 (touch devices have no Ctrl+F) opens the same bar
	useEffect(() => {
		const onOpen = () => openFind();
		window.addEventListener("pi-open-find", onOpen);
		return () => window.removeEventListener("pi-open-find", onOpen);
	}, []);
	// compact progress: server truth (state.compacting) drives the banner so ALL
	// devices see it and it survives a client-side await timeout (the server
	// keeps compacting and the next state frame clears the banner)
	const showCompact = compacting || !!(state as any).compacting;
	const [compactStarted, setCompactStarted] = useState(0);
	const [, setCompactTick] = useState(0);
	const [compactDone, setCompactDone] = useState(false);
	const [versionsOpen, setVersionsOpen] = useState(false);
	const [versionsList, setVersionsList] = useState<any[] | null>(null);
	// picker lives in the stats bar (arena sonnet-5 review): refetch every open —
	// never stale across sessions; switch delegates to the hub (lossless)
	const toggleVersions = async () => {
		const next = !versionsOpen;
		setVersionsOpen(next);
		if (next) {
			setVersionsList(null);
			try { const r = await (agent as any).versions(); setVersionsList(r?.versions || []); } catch (err: any) { note(err?.message || String(err)); }
		}
	};
	const switchVersion = async (vid: number) => {
	 try {
	  const r = await (agent as any).restoreVersion(vid);
	  if (!r?.ok) throw new Error(r?.reason || r?.error || "switch failed");
	   note(`🕘 switched to version #${vid} — the replaced tail was saved as a new version (nothing lost)`);
	   setVersionsOpen(false);
	 } catch (err: any) { note(err?.message || String(err)); }
	};
	// STRANDED-SESSION BANNER (2026-10-23 mobile incident): the tab's URL/bookmark
	// can pin a session whose conversation CONTINUED under a new id (server-restart
	// reseed / migration) with an identical title — the device then shows a dead
	// transcript ending in aborted/error and "nothing syncs". When the last turn
	// ended aborted/error, ask the server for a newer same-title session and offer
	 // the jump.
	const [continuation, setContinuation] = useState<any | null>(null);
	const lastStop = state.messages.length ? (state.messages[state.messages.length - 1] as any)?.stopReason : undefined;
	useEffect(() => {
	 if (state.isStreaming || (lastStop !== "aborted" && lastStop !== "error")) { setContinuation(null); return; }
	 let alive = true;
	 (async () => {
	  try {
	   const sid = (agent as any).currentSessionId;
	   if (!sid) return;
	   const r = await fetch(`/api/agent/continuation/${encodeURIComponent(sid)}`);
	   if (!r.ok) return;
	   const j = await r.json();
	   if (alive) setContinuation(j?.continuation || null);
	  } catch { /* offline — no banner */ }
	 })();
	 return () => { alive = false; };
	}, [lastStop, state.isStreaming]);
	const compactSid = useRef<string | null>(null);
	const compactSettled = useRef(false); // compact() reply path already handled it
	useEffect(() => {
		if (!showCompact) return;
		compactSettled.current = false;
		compactSid.current = (agent as any).currentSessionId ?? null; // session-gate the transition
		setCompactStarted((s) => s || Date.now());
		const t = setInterval(() => setCompactTick((x) => x + 1), 1000); // elapsed ticker
		return () => clearInterval(t);
	}, [showCompact]);
	// transition true→false: completion or session switch. The state frame of a
	// DIFFERENT session also flips compacting:false — gate on session id so
	// clicking another session no longer prints a bogus "compaction finished"
	// (user report 2026-10-23).
	const wasCompacting = useRef(false);
	useEffect(() => {
		if (showCompact) { wasCompacting.current = true; return; }
		if (!wasCompacting.current) return;
		wasCompacting.current = false;
		setCompactStarted(0); // next run starts the ticker from 0
		const same = (agent as any).currentSessionId === compactSid.current;
		compactSid.current = null;
		setCompactDone(false);
		if (!same || compactSettled.current) return;
		// reply path didn't settle (client await timed out / other device pressed)
		note("⤓ compaction ended — the compacted-context block at the top was refreshed");
	}, [showCompact]);
	const scrollToSummary = () => {
		const el = scrollRef.current?.querySelector(".pw-compact-note") as HTMLDetailsElement | null;
		if (el) {
			try { el.open = true; } catch { /* noop */ }
			el.scrollIntoView({ block: "start", behavior: "smooth" });
		}
	};
	const toolResults = new Map<string, ToolResultMessage>();
	for (const m of state.messages) {
		if (m.role === "toolResult") toolResults.set((m as ToolResultMessage).toolCallId, m as ToolResultMessage);
	}
	const summaryIdx = state.messages.findIndex((m: any) => m?.isCompactionSummary);

	return (
		<div class="pw-chat" data-drag={dragOver ? "1" : undefined}
			onDragEnter={onDragEnterRow} onDragLeave={onDragLeaveRow} onDragOver={onDragOverRow} onDrop={onDropRow}>
			<div class="pw-scroll" ref={scrollRef} onScroll={onScroll} onWheel={unstick} onTouchStart={unstick}>
				<div class="pw-thread">
				 {continuation && (
				  <div class="pw-continuation">
				   <span>⏹ This session ended — the conversation continues in a newer session ({continuation.messageCount ?? "?"} msgs)</span>
				   <button type="button" class="pw-continuation-open" onClick={() => { setContinuation(null); window.dispatchEvent(new CustomEvent("pi-open-session", { detail: continuation.id })); }}>open it</button>
				  </div>
				 )}
					{hiddenMsgs > 0 && (
					<div class="pw-expand">
						<button
							type="button"
							class="pw-expand-btn"
							title={displayFrom && filledSeq ? "reveals the previous turn — in memory when it is loaded, fetched from the server when it is not" : filledSeq ? "fetches the previous turn from the server" : "reveals the previous turn from memory"}
							onClick={() => { void expandTurns(); }}
						>
							⤒ Load earlier turns
							{displayFrom || 0 ? ` · ${displayFrom} in view hidden` : ""}
							{filledSeq > 0 ? ` · ${filledSeq} not loaded` : ""}
						</button>
					</div>
					)}
					{state.messages.map((m: any, i: number) => (
					<Fragment key={keyOf(m)}>
					{displayFrom != null && i < displayFrom ? null /* hidden by the user-turn display gate */ : (
					/* data-seq = the ABSOLUTE seq: the find jump targets rows by seq, never by
					   array index (a prefix fill prepends the array and shifts every index) */
					<div class={"pw-anchor" + (highlightSeq === filledSeq + i ? " pw-find-target" : hitSeqSet.has(filledSeq + i) ? " pw-find-mark" : "")} data-seq={filledSeq + i}>
					<>
					{editingIdx !== null && i === editingIdx + 1 && (
						<div class="pw-edit-divider">messages below will be replaced — the old turn is saved as a restorable version on Resubmit</div>
					)}
					<MessageView
						message={m}
						toolResults={toolResults}
						pending={state.pendingToolCalls}
						partials={partials.current}
						isLast={i === state.messages.length - 1 && !state.streamingMessage}
						index={i}
						justUpdated={compactDone && i === summaryIdx}
						dimmed={editingIdx !== null && i > editingIdx}
						canMutate={!state.isStreaming && (agent as any).serverSide === true}
						onEditMessage={(idx: number) => setEditingSeq(filledSeq + idx)}
						editing={editingIdx === i}
						onSaveEdit={saveEdit}
						onCancelEdit={() => setEditingSeq(null)}
						onRetry={retry}
						onRetryNow={retry}
						onCancelRetry={onCancelRetry}
						retryState={retryState}
						onContinue={continueRun}
						onOpenPeer={setPeerOpen}
						onOpenFile={openFileViewer}
						/>
					</>
					</div>
					)}
					</Fragment>
				))}
					{state.streamingMessage ? (
						<MessageView
							key="streaming"
							message={state.streamingMessage}
							streaming
							toolResults={toolResults}
							pending={state.pendingToolCalls}
							partials={partials.current}
						/>
					) : null}
					{state.isStreaming && !state.streamingMessage && <div class="pw-thinking-hint">thinking…</div>}
					</div>
					</div>
					{findOpen && (
						<ChatFindBar
							query={findQ}
							onQuery={onFindQuery}
							hits={findHits}
							index={findIndex}
							meta={findMeta}
							onStep={stepHit}
							onJump={jumpToHit}
							onClose={closeFind}
						/>
					)}
					{peek && (
						<PeekSheet
							title={`${peek.role === "user" ? "Your message" : "Assistant"}${peek.turn ? ` · turn ${peek.turn}` : ""}`}
							sub={`seq ${peek.fromSeq}–${peek.toSeq} · read-only peek${peek.source === "server" ? " (fetched from the session on the server)" : " (from memory)"} · not in the live window`}
							index={findIndex}
							count={findHits.length}
							onStep={stepHit}
							onClose={() => setPeek(null)}
						>
							<div class="pw-peek-thread" ref={peekScrollRef}>
								{peek.messages.map((m: any, i: number) => (
									<div class={"pw-anchor" + (peek.fromSeq + i === peek.hitSeq ? " pw-find-target" : "")} data-seq={peek.fromSeq + i} key={keyOf(m)}>
										<MessageView message={m} toolResults={peekToolResults} />
									</div>
								))}
							</div>
						</PeekSheet>
					)}
					{pendingSteer && (
					<div class="pw-steer-chip" role="status">
					<span class="pw-steer-ico">⏩</span>
					<span class="pw-steer-body">
					 <span class="pw-steer-label">steering — sends after the current step</span>
					 <span class="pw-steer-text">{pendingSteer.text}</span>
					</span>
					<button type="button" class="pw-steer-btn" title="Edit — pull back into the composer" onClick={editSteer}>✎</button>
					<button type="button" class="pw-steer-btn pw-steer-cancel" title="Cancel steering message" onClick={cancelSteer}>✕</button>
					</div>
					)}
					<TerminalPanel
					open={termOpen}
					command={termCmd}
					onCommandDone={() => setTermCmd(null)}
					onClose={() => setTermOpen(false)}
					/>
					<Editor
					agent={agent}
					onSent={forceStick}
					steerDraft={steerDraft}
					onPickModel={() => window.dispatchEvent(new CustomEvent("pi-open-model-selector"))}
				textFiles={textFiles}
				images={images}
				getImages={() => imagesRef.current}
				getTextFiles={() => textFilesRef.current}
				getChipsTouched={() => chipsTouchedRef.current}
				pendingAttach={pendingAttach}
				attachNote={attachNote}
				onRemoveTextFile={removeTextFile}
				onRemoveImage={(idx) => setImages((prev) => prev.filter((_, j) => j !== idx))}
				onAddImage={(name, data, mimeType, hash) => {
					// data is base64 (a forwarded or recalled image) or a Blob (a paste); a hash means the bytes
					// are on the server already, so nothing is re-encoded and nothing is re-uploaded
					void addAttachment(name, typeof data === "string" ? { base64: data, mimeType, hash } : { blob: data, mimeType, hash }, { encode: !hash });
				}}
				onNote={note}
				pasteOffer={pasteOffer}
				onPasteOffer={setPasteOffer}
				onDeviceFile={acceptDeviceFile}
				onDeviceText={addDeviceText}
				onOpenPicker={() => setPicker({ open: true, initialFile: null })}
				onOpenFile={openFileViewer}
				onClearAttachments={() => {
					deviceCharges.current.clear(); // sent chips are consumed — their budget is free again
					// origin moves to a stash (NOT deleted): a failed-send RESTORE must be able to
					// re-charge the device chips it brings back (6.2-astra B)
					deviceLastOrigin.current = new Set(deviceOrigin.current);
					deviceOrigin.current.clear();
					setTextFiles([]);
					setImages([]);
				}}
				onRestoreAttachments={(files, imgs) => {
					// Rebuild charges WITHOUT replacing the map wholesale (6.3-astra P1): a wholesale
					// replacement (a) charged workspace chips that never belonged to the device budget
					// and (b) invalidated the owner Symbols of IN-FLIGHT reads, which then abort
					// silently. Keep IN-FLIGHT reservations untouched, re-charge only device-origin
					// chips (current origin OR the send-consumed stash), drop the rest.
					const keep = new Set(files.map((f) => f.path));
					for (const p of [...deviceCharges.current.keys()]) {
						if (!keep.has(p) && !deviceInFlightPaths.current.has(p)) deviceCharges.current.delete(p);
					}
					const origin = (p: string) => deviceOrigin.current.has(p) || deviceLastOrigin.current.has(p);
					for (const f of files) {
						if (!origin(f.path) || deviceCharges.current.has(f.path)) continue;
						deviceCharges.current.set(f.path, { owner: Symbol(f.path), bytes: utf8Bytes(f.content) });
					}
					for (const p of [...deviceOrigin.current]) if (!keep.has(p) && !deviceInFlightPaths.current.has(p)) deviceOrigin.current.delete(p);
					for (const p of [...deviceLastOrigin.current]) if (keep.has(p)) { deviceOrigin.current.add(p); deviceLastOrigin.current.delete(p); }
					setTextFiles(files);
					setImages(imgs);
				}}
			/>
			<PeerStrip agent={agent} onOpen={setPeerOpen} />
			{peerOpen && <PeerPanel agent={agent} peer={peerOpen} onClose={() => setPeerOpen(null)} />}
			<UsageBar agent={agent} canCompact={(agent as any).serverSide === true && !state.isStreaming && state.messages.length > 6} compacting={compacting} onCompact={compact}
			 canVersions={(agent as any).serverSide === true} versionsOpen={versionsOpen} versionsList={versionsList}
			 onToggleVersions={toggleVersions} onSwitchVersion={switchVersion} />
			{compactDone ? (
				<div class="pw-compact-progress pw-compact-done" role="status">
					<span aria-hidden="true">✓</span>
					<span>Context compacted — the compacted-context summary at the top was just updated.</span>
					<button type="button" class="pw-compact-view" onClick={scrollToSummary}>⤒ view summary</button>
				</div>
				) : showCompact ? (
				<div class="pw-compact-progress" role="status">
					<span class="pw-compact-spinner" aria-hidden="true">⤓</span>
					<span>Compacting context… summarizing older history into a checkpoint. The recent tail stays verbatim; this can take minutes on long sessions (the page may be left open).</span>
					<span class="pw-compact-elapsed">{compactStarted ? `${Math.floor((Date.now() - compactStarted) / 60000)}:${String(Math.floor(((Date.now() - compactStarted) / 1000) % 60)).padStart(2, "0")} elapsed` : "starting…"}</span>
				</div>
				) : null}
			<FilePickerDialog
				open={picker.open}
				initialFile={picker.initialFile}
				onPick={addPicked}
				onDeviceFiles={addDeviceFiles}
				onClose={() => setPicker((p) => ({ ...p, open: false }))}
			/>
		</div>
	);
}

// ----------------------------------------------------------------------------
// Editor (plan P2): auto-grow textarea, Enter=send / Shift+Enter=newline,
// IME-safe, Send↔Stop with TEXT LABELS (§2.7), draft persistence
// ----------------------------------------------------------------------------
const DRAFT_KEY = "pi.web.draft";
const MAX_TEXT_ATTACH = 6;
const MAX_IMAGE_ATTACH = 4;
/** Feather-style paperclip (stroke=currentColor) — an emoji 📎 renders
 *  fixed-size and dark in BOTH themes (user report); SVG inherits the pill's
 *  color and scales with it. Same pattern as main.tsx's Icon. */
const PaperclipIcon = () => (
	<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
		<path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
	</svg>
);
// ENTER BEHAVIOR (mobile multi-line, sonnet-5 design 2026-10-24): desktop
// Enter=send is unchanged; on coarse pointers (phones) Enter inserts a newline —
// the soft keyboard has no Shift/Ctrl, so Enter=send made multi-line IMPOSSIBLE
// (user report). Tri-state pref for the counter-case (bluetooth keyboard on a
// tablet): "auto" | "always" | "never" in pi.enterSends. Ctrl/Cmd+Enter always
// sends in every mode — one muscle-memory shortcut app-wide (mirrors the edit
// textarea's Ctrl+Enter=Resubmit). enterkeyhint relabels the soft key to match.
type EnterSendsPref = "auto" | "always" | "never";
export const enterSendsPref = (): EnterSendsPref => {
	try {
		const v = localStorage.getItem("pi.enterSends");
		if (v === "always" || v === "never" || v === "auto") return v;
	} catch { /* private mode */ }
	return "auto";
};
// TURNS VISIBLE (user request 2026-10-27): how many conversational turns a
// sparse (large, tail-first) session shows before "⤒ Load earlier turns" has to
// be used. Default 3. Only the sparse view is gated — small sessions always
// render in full, so this is a VIEW preference, never a data change.
export const TURNS_VISIBLE_DEFAULT = 3;
export const turnsVisiblePref = (): number => {
	try {
		const v = Number(localStorage.getItem("pi.turnWindow"));
		if (Number.isFinite(v) && v >= 1) return Math.min(20, Math.floor(v));
	} catch { /* private mode */ }
	return TURNS_VISIBLE_DEFAULT;
};
export const setTurnsVisible = (n: number): number => {
	const v = Math.max(1, Math.min(20, Math.floor(Number(n) || TURNS_VISIBLE_DEFAULT)));
	try { localStorage.setItem("pi.turnWindow", String(v)); } catch { /* quota */ }
	window.dispatchEvent(new CustomEvent("pi-turn-window-changed", { detail: v }));
	return v;
};

const computeEnterSends = (pref: EnterSendsPref) => {
	if (pref === "always") return true;
	if (pref === "never") return false;
	try { return !window.matchMedia("(pointer: coarse)").matches; } catch { return true; }
};

export function Editor({
	agent,
	onSent,
	onPickModel,
	steerDraft,
	textFiles,
	images,
	getImages,
	getTextFiles,
	getChipsTouched,
	pendingAttach,
	attachNote,
	pasteOffer,
	onPasteOffer,
	onDeviceFile,
	onDeviceText,
	onRemoveTextFile,
	onRemoveImage,
	onAddImage,
	onNote,
	onOpenPicker,
	onOpenFile,
	onClearAttachments,
	onRestoreAttachments,
}: {
	agent: Agent;
	onSent?: () => void;
	onPickModel?: () => void;
	steerDraft?: { text: string; seq: number } | null;
	textFiles: Array<{ path: string; content: string }>;
	/** (cb303ba fix) the CURRENT text-file chips at send time — Editor is a SEPARATE
	 *  component from ChatView, so textFilesRef is NOT in scope here; a stale render-closure
	 *  prop would drop files attached during the attach-wait (the very bug A-01 fixed). */
	getTextFiles: () => Array<{ path: string; content: string }>;
	/** (neon S1) synchronous chip-mutation counter from ChatView — render-lag-immune. */
	getChipsTouched?: () => number;
	images: ComposerImage[];
	/** The composer reads the CURRENT list at send time (an in-flight attach must not be dropped). */
	getImages: () => ComposerImage[];
	/** In-flight encodes/uploads; send() waits for this to reach 0 before it reads the list. */
	pendingAttach: { current: number };
	attachNote: string;
	pasteOffer: { raw: string; content: string; lang: string; cleanup: boolean } | null;
	onPasteOffer: (offer: { raw: string; content: string; lang: string; cleanup: boolean } | null) => void;
	onDeviceFile: (file: File) => boolean;
	onDeviceText: (base: string, content: string) => boolean;
	onRemoveTextFile: (path: string) => void;
	onRemoveImage: (idx: number) => void;
	onAddImage: (name: string, data: string | Blob, mimeType: string, hash?: string) => void;
	onNote: (msg: string) => void;
	onOpenPicker: () => void;
	onOpenFile: (path: string) => void;
	onClearAttachments: () => void;
	onRestoreAttachments: (files: Array<{ path: string; content: string }>, imgs: Array<{ name: string; data: string; mimeType: string; preview: string }>) => void;
}) {
	const [value, setValue] = useState(() => {
		try {
			return localStorage.getItem(DRAFT_KEY) || "";
		} catch {
			return "";
		}
	});
	// (neon S1): SYNCHRONOUS draft-touch tracking — valueRef/textFilesRef mirror at RENDER,
	// so a fast failure between setValue("") and the next commit read STALE refs and the
	// restore gate refused to give the draft back (permanent loss). These counters bump in
	// the mutation handlers themselves (no render involved).
	const draftTouchedRef = useRef(0);
	// (astra chat3 review A-01): send() may await up to 15s on pendingAttach — the render
	// closure's `value` goes stale the moment the user keeps typing. Mirror it for
	// read-at-use time, like textFilesRef.
	const valueRef = useRef(value);
	valueRef.current = value;
	const [streaming, setStreaming] = useState(agent.state.isStreaming);
	// STOPPING = a Stop was sent and the SERVER has not confirmed yet (user report 2026-10-31: the client
	// used to fake the end locally, so the button turned into Send while generation continued and there was
	// no way to kill it). While stopping, the button stays a Stop and re-sends.
	const [stopping, setStopping] = useState<boolean>(!!(agent as any).stopping);
	// hub-side pending steering message (chip up ⇒ Steer hidden/Enter blocked —
	// depth 1; grok review P2: a second mid-run send would be REJECTED and a
	// fire-and-forget send would silently destroy the typed text)
	const [pendingSteer, setPendingSteer] = useState<any>((agent as any).pendingPrompt ?? null);
	const serverSide = !!(agent as any).serverSide; // local (?local=1) loop has no steering
	const taRef = useRef<HTMLTextAreaElement>(null);
	const composing = useRef(false);
	const sending = useRef(false);
	// same resolver main.tsx gives the Agent: ls fast tier → backend → server race
	const resolver = useRef<((p: string) => Promise<string | undefined>) | null>(null);
	const getResolver = () => (resolver.current ??= createApiKeyResolver(getAppStorage().providerKeys));
	// attachment state (textFiles/images/attachNote) lives in ChatView so sent-message
	// file chips can re-open the explorer at that file (user request)

	useEffect(() => {
		return agent.subscribe((ev: any) => {
			// pi-agent-core flips isStreaming=false in finishRun() AFTER agent_end
			// listeners settle — re-sync on idle or the button sticks on "Stop"
			// (README bugs.md: "STOP button stuck")
			if (ev.type === "agent_end") {
				agent.waitForIdle().then(() => setStreaming(agent.state.isStreaming));
			}
			if (ev.type === "steering" || ev.type === "state-snapshot") {
				setPendingSteer((agent as any).pendingPrompt ?? null);
			}
			setStreaming(agent.state.isStreaming);
			setStopping(!!(agent as any).stopping);
		});
	}, [agent]);

	// an unconfirmed stop is a real state the user must see (and be able to retry): the server needs up to
	// its kill grace (~6s) and, when a run is wedged, escalates to a forced kill — say so instead of lying
	useEffect(() => {
		if (!stopping || !streaming) return;
		const t = setTimeout(() => {
			if (!(agent as any).stopping) return;
			onNote("stop not confirmed yet — the server is still working on it. Click Stop again to escalate.");
		}, 9000);
		return () => clearTimeout(t);
	}, [stopping, streaming, agent]);

	// draft persistence
	useEffect(() => {
		try {
			if (value) localStorage.setItem(DRAFT_KEY, value);
			else localStorage.removeItem(DRAFT_KEY);
		} catch {
			/* quota */
		}
	}, [value]);

	// steering ✎: pull the pending message back into the composer (text pre-fills,
	// focus moves here so the user can modify or send immediately)
	useEffect(() => {
		if (!steerDraft || typeof steerDraft.text !== "string") return;
		setValue(steerDraft.text);
		const ta = taRef.current;
		if (ta) {
			ta.focus();
			try { ta.setSelectionRange(steerDraft.text.length, steerDraft.text.length); } catch { /* older engines */ }
		}
	}, [steerDraft?.seq]);

	// focus returns to the composer after an inline-edit save (arena review #9)
	useEffect(() => {
		const onFocus = () => taRef.current?.focus();
		window.addEventListener("pi-composer-focus", onFocus);
		return () => window.removeEventListener("pi-composer-focus", onFocus);
	}, []);

	// auto-grow
	useLayoutEffect(() => {
		const ta = taRef.current;
		if (!ta) return;
		ta.style.height = "auto";
		ta.style.height = Math.min(ta.scrollHeight, 200) + "px";
	}, [value]);

	// --- attachments (state in ChatView; this component renders + pastes) ---
	// Insert at the CURRENT caret (offer actions, auto-fence): splice the controlled value and
	// restore the caret after the insertion on the next render (pendingSel) — astra B2-1.
	const pendingSel = useRef<number | null>(null);
	const insertAtSelection = (s: string): boolean => {
		if (composing.current) return false; // never clobber a live IME composition (sol #5)
		const ta = taRef.current;
		if (!ta) { setValue((v) => v + s); return true; }
		// the textarea normalizes CRLF to LF — offsets computed on raw bytes would drift (sol #4)
		const ins = s.replace(/\r\n?/g, "\n");
		const a = ta.selectionStart ?? ta.value.length;
		const b = ta.selectionEnd ?? a;
		const next = ta.value.slice(0, a) + ins + ta.value.slice(b);
		if (next === ta.value) { // no render will fire → the [value] effect would leave pendingSel stale
			try { ta.focus(); ta.setSelectionRange(a + ins.length, a + ins.length); } catch { /* older engines */ }
			return true;
		}
		pendingSel.current = a + ins.length;
		setValue(next);
		return true;
		};
	/** Insert a fenced block as a CODE BLOCK, not mid-word (sol #3): pad with newlines when the
	 *  caret is not already at a line boundary. Used by auto-fence AND “Clean & insert”. */
	const insertFenced = (content: string, lang: string): boolean => {
		const ta = taRef.current;
		const a = ta?.selectionStart ?? 0;
		const b = ta?.selectionEnd ?? 0;
		const v = ta?.value ?? "";
		const before = a > 0 && v[a - 1] !== "\n" ? "\n" : "";
		const after = b < v.length && v[b] !== "\n" ? "\n" : "";
		return insertAtSelection(before + fenceCode(content, lang) + after);
	};
	useLayoutEffect(() => {
		if (pendingSel.current == null) return;
		const ta = taRef.current;
		if (!ta) return;
		const p = pendingSel.current;
		pendingSel.current = null;
		ta.focus();
		try { ta.setSelectionRange(p, p); } catch { /* older engines */ }
	}, [value]);
	// clipboard paste (2026-12-22 redesign): FILE items first (images → the image funnel, other
	// files → the device-text funnel — only an ACTUAL routed file preventDefaults, astra B4-2);
	// then text: recognized code either auto-fences (the byte-identical formatting-only case) or
	// parks in a NON-BLOCKING offer strip (cleanup needed or ≥64KiB) — never a silent transform.
	// iOS can hand us HEIC/AVIF which vision APIs reject — MIME allowlist + size cap (grok p7).
	const PASTE_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
	const onPaste = (e: ClipboardEvent) => {
		const items = e.clipboardData?.items;
		if (!items) return;
		if (composing.current || (e as any).isComposing) return; // IME mid-composition: never intercept (sol #5)
		onPasteOffer(null); // every paste clears the previous offer — no timer, no silent loss
		let routedFile = false;
		for (const item of Array.from(items)) {
			if (item.kind !== "file") continue;
			if (item.type.startsWith("image/")) {
				const file = item.getAsFile();
				if (!file) continue;
				if (!PASTE_MIME.has(item.type)) {
					e.preventDefault();
					onNote(`pasted image type "${item.type}" not supported — use PNG/JPEG/WebP/GIF`);
					continue;
				}
				if (file.size > 8 * 1024 * 1024) {
					e.preventDefault();
					onNote("pasted image too large (>8MB)");
					continue;
				}
				e.preventDefault(); // image wins over any text representation
				routedFile = true;
				// the Blob travels as-is: the encode+upload funnel (ChatView.addAttachment) decodes it once,
				// capped, so a 12MP pasted photo is never materialised here
				onAddImage(file.name || "pasted-image", file, file.type || "image/png");
			} else {
				const file = item.getAsFile();
				// preventDefault ONLY when the file is actually accepted — a rejection keeps the
				// native paste so the clipboard content is never swallowed (sol blocker #2)
				if (file && onDeviceFile(file)) { e.preventDefault(); routedFile = true; }
			}
		}
		const raw = e.clipboardData?.getData("text/plain") || "";
		if (!raw || routedFile) return; // mixed clipboard: files routed, text pastes natively
		const parsed = parseClipboardCode(raw, { hljs }); // hljs: optional detection + markdown guard
		if (!parsed) return; // prose / weak evidence / over budget → native paste
		e.preventDefault(); // we own this paste from here on
		if (!parsed.cleanup && utf8Bytes(raw) < PASTE_OFFER_BYTES) {
			// recognized clean paste → attach as a `pasted-code.<ext>` chip: gives the paste a
			// VISIBLE preview icon in the composer AND a collapsible attachment in the sent bubble
			// (user report 2026-12-22: auto-fencing was invisible — no chip, no icon). The chip rides
			// into the prompt through the same inline wire format, so the model sees identical bytes.
			// hljs ids → file extensions (astra: alias completeness for hljs-detected languages)
			const ext = ({ powershell: "ps1", objectivec: "m", ruby: "rb", vbnet: "vb" } as Record<string, string>)[parsed.lang] || parsed.lang || "txt";
			// budget/count rejection falls back to fenced insertion — the paste is never swallowed
			if (!onDeviceText(`pasted-code.${ext}`, parsed.content)) insertFenced(parsed.content, parsed.lang);
		} else {
			onPasteOffer({ raw, content: parsed.content, lang: parsed.lang, cleanup: parsed.cleanup });
		}
	};
	// recomputed per render (cheap matchMedia) — a settings change applies on the
	// next keystroke without any event plumbing
	const enterSends = computeEnterSends(enterSendsPref());

	const send = async () => {
		// A SEND WHILE STOPPING (user report 2026-10-31): the server may still be streaming for a few
		// seconds, and a prompt in that window is converted into a STEER — the opposite of what someone who
		// just pressed Stop wants. Refuse, and keep the draft.
		if ((agent as any).sendWouldSteer || ((agent as any).stopping && streaming)) {
			onNote("still stopping — send again in a moment (the run has not confirmed yet)");
			return;
		}
		// a paste/upload may still be in flight: wait for it (bounded), then read the CURRENT images — a
		// fast Send used to fire before setImages landed and silently drop the photo (grok review 2026-10-28)
		const waited = Date.now();
		while (pendingAttach.current > 0 && Date.now() - waited < 15000) await new Promise((r) => setTimeout(r, 50));
		if (pendingAttach.current > 0) {
			// still encoding/uploading AFTER the wait (a slow link): sending now would silently drop the
			// attachment (grok pre-restart review, P1), so refuse and keep the draft.
			onNote("an attachment is still uploading — try again in a moment");
			return;
		}
		// (A-01) SNAPSHOT AT USE TIME: the wait above can span seconds of typing/attaching — read
		// the CURRENT text and text files, not the render closure's, or setValue("") below wipes
		// what the user typed during the wait and the new file chips are consumed but never sent.
		const text = (valueRef.current || "").trim();
		const filesNow = getTextFiles ? getTextFiles() : textFiles;
		const attached = getImages();
		const hasAttachments = filesNow.length > 0 || attached.length > 0;
		// server-side agent: a send DURING a run becomes a steering message (held
		// until the current thinking/toolcall completes) — allowed. The local
		// in-browser loop throws on concurrent prompts, so it still blocks.
		if ((!text && !hasAttachments) || sending.current) return;
		if (agent.state.isStreaming && !serverSide) return;
		const steering = serverSide && (agent.state.isStreaming || !!pendingSteer);
		if (steering && pendingSteer) {
			onNote("steering message already pending — cancel or edit it first");
			return;
		}
		// WS payload cap: /ws/agent frames over 25MB kill the socket — cap total
		// image bytes (raw ≈ base64×0.75) at 12MB (grok r3: 4×8MB ≈ 42MB base64)
		// the cap protects the WS FRAME (25MB), so only an image that still travels INLINE counts — a
		// hash-only part is a few dozen bytes (grok review 2026-10-28)
		const imageBytes = attached.reduce((n, im) => n + (im.hash ? 0 : (im.bytes ?? Math.floor((im.data?.length || 0) * 0.75))), 0);
		if (imageBytes > 12 * 1024 * 1024) {
			onNote("attachments too large (>12MB total) — remove an image");
			return;
		}
		sending.current = true;
		try {
			// pre-send key check (parity with the patched old UI: full resolver incl.
			// server race, not just the fast tier). Server-side agent: keys live in
			// .pi/auth.json on the server — skip (no browser key prompt).
			const provider = agent.state.model?.provider;
			if (provider && !(agent as any).serverSide) {
				const key = await getResolver()(provider);
				if (!key) {
					const entered = window.prompt(`No API key for "${provider}".\nEnter it (stored locally in your browser):`);
					if (!entered?.trim()) return; // abort the send, keep the draft
					await getAppStorage().providerKeys.set(provider, entered.trim());
				}
			}
			setValue(""); // clear only once we know we can send
			onPasteOffer(null); // an accepted send consumes the offer's raw paste (astra B2-1)
			// inline text attachments as fenced blocks (fence length > any inner backtick run) +
			// send images via the images param. The shared serializer pins the EXISTING wire format;
			// UserBubble parses the same blocks for its collapsed display.
			const fullText = inlineTextAttachments(text, filesNow);
			// a hash is enough: the server owns the bytes (it hydrates them for the model), so the frame stays
			// kilobytes instead of megabytes. `data` is the fallback when the upload did not go through.
			// `hash`/`bytes` are WIRE fields (pi-agent-core's ImageContent has no hash) — the hub replaces them
			// with the bytes it stores before the model call, so the cast is deliberate
			const imgs: any[] = attached.map((im) => (im.hash
				? { type: "image", mimeType: im.mimeType, hash: im.hash, bytes: im.bytes }
				: { type: "image", mimeType: im.mimeType, data: im.data }));
			// empty text + images → a single space: Anthropic rejects empty text blocks
			const outText = fullText || (imgs.length ? " " : "");
			const restoreRaw = valueRef.current; // untrimmed pre-send value (read at use time, A-01)
			const restoreFiles = filesNow;
			const restoreImages = attached;
			// (A-02) RESTORE GATE: a failed send's draft belongs to THAT send — if the user has
			// already typed new text or attached new files while the hub was deciding, restoring
			// would clobber the new draft (or mix message A's file into message B). The text
			// half of the old guard kept new typing but still replaced the chips wholesale.
			const restoreFailedSend = (reason?: string) => {
				// (neon S1) render-lag-immune gate: SYNCHRONOUS counters instead of render-mirrored
				// refs — a fast rejection between setValue("") and the next commit used to read the
				// STALE pre-send text and permanently refuse the restore (draft lost)
				const chipsUntouched = typeof getChipsTouched !== "function" || getChipsTouched() === chipsAtSendClear;
				if (draftTouchedRef.current > 0 || !chipsUntouched) {
					onNote(`send failed — composer changed since; failed draft not restored${reason ? ` (${reason})` : ""}`);
					return;
				}
				setValue(restoreRaw);
				onRestoreAttachments(restoreFiles, restoreImages);
			};
			onClearAttachments();
			// (neon S1) baseline AFTER the clear: any keystroke or chip change from here until the
			// restore decision is a NEW draft the gate must not clobber (refs update synchronously)
			draftTouchedRef.current = 0;
			const chipsAtSendClear = typeof getChipsTouched === "function" ? getChipsTouched() : -1;
			// steering path awaits the hub's accept/reject: a rejected steer (depth 1
			// lost a race with another device, hub timeout) must NOT destroy the text
			const dispatch = steering && typeof (agent as any).steer === "function"
				? (agent as any).steer(outText, imgs.length ? imgs : undefined)
				: (imgs.length ? agent.prompt(outText, imgs) : agent.prompt(outText));
			void Promise.resolve(dispatch)
				.then((res: any) => {
					// restore ONLY on an explicit hub rejection. A timeout/lost socket is
					// an UNKNOWN state — the run/steer may be live server-side (runs
					// survive disconnects; prompt replies arrive at run end), and
					// restoring would re-send text that's already queued/running
					// (2026-10-22 bug: prompts reappeared in the composer after 20s).
					if (res && res.accepted === false && !res.timedOut && !res.lost) {
						console.warn("[chat] send rejected:", res.reason);
						restoreFailedSend(String(res.reason || "not accepted")); // (A-02)+(neon S1) one combined note, never clobber a changed composer
					} else if (res && (res.timedOut || res.lost)) {
						console.warn("[chat] send reply unresolved:", res.reason);
					}
				})
				.catch((err: any) => {
					console.error("[chat] send failed:", err);
					restoreFailedSend(); // (A-02) gated
				});
			// grok P2 review: hold the double-send guard until the run has ACTUALLY
			// started (isStreaming flips asynchronously) — a fast Enter/Enter would
			// otherwise slip a second prompt() through the pre-stream gap. A send that
			// went out WHILE streaming (steering) skips the wait — it's already running.
			const t0 = Date.now();
			while (!agent.state.isStreaming && Date.now() - t0 < 1000) {
				await new Promise((r) => setTimeout(r, 25));
			}
			onSent?.();
		} finally {
			sending.current = false;
		}
	};

	const stop = () => {
		// pi-TUI parity (interactive-mode restoreQueuedMessagesToEditor({abort:true}):
		// aborting with a pending steering message RECALLS its text (+ images) into
		// the composer instead of silently dropping it — the user can modify or
			// re-send. Depth 1 ⇒ there is at most one pending message to recall.
		if (pendingSteer) {
			const text = String(pendingSteer.text || "");
			(agent as any).cancelSteering?.();
			const steerImages = pendingSteer.images;
			if (steerImages && steerImages.length) {
				// the recalled images come back through a state frame, i.e. possibly REDACTED (hash only) —
				// hydrate them like ✎-edit recall does, or Stop would silently drop the photos
				// (review report.md L1, 2026-10-27).
				void (async () => {
					try {
						const filled = await hydrateImageParts(steerImages.filter((im: any) => im?.type === "image"), currentSessionId(agent));
						for (const im of filled) {
							if (im?.data && im.mimeType) onAddImage(`stopped-${Date.now().toString(36)}`, im.data, im.mimeType, im.hash);
						}
					} catch { /* offline: the text still comes back */ }
				})();
			}
			if (text) {
				setValue((cur) => (cur.trim() ? cur.replace(/\s*$/, "") + "\n\n" + text : text)); // never clobber a live draft
				const ta = taRef.current;
				if (ta) { ta.focus(); try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch { /* older engines */ } }
			}
		}
		agent.abort();
	};

	const onKeyDown = (e: KeyboardEvent) => {
		if (e.key !== "Enter") return;
		// (astra chat3 review A-03, fixed per neon S1): key auto-repeat fires Enter at ~30Hz —
		// a held key must not machine-gun send(), and the early return used to SKIP
		// preventDefault, letting each repeat inject a newline into the composer
		if (e.repeat) { e.preventDefault(); return; }
		// IME-safe: never send while composing (checked FIRST — unchanged)
		if (composing.current || (e as any).isComposing || e.keyCode === 229) return;
		// Ctrl/Cmd+Enter always sends — universal override in every enterSends mode
		if (e.ctrlKey || e.metaKey) {
			e.preventDefault();
			if (!streaming || (agent as any).serverSide) send();
			return;
		}
		// newline mode (coarse pointer / "never" pref): let the browser insert \n —
		// this is the fix for "can't use return key" on mobile
		if (!enterSends) return;
		// desktop Shift+Enter / Alt+Enter still insert a newline
		if (e.shiftKey || e.altKey) return;
		e.preventDefault();
		// streaming + server-side ⇒ Enter STEERS (held until the step completes)
		if (!streaming || (agent as any).serverSide) send();
	};

	return (
		<div class="pw-editor">
			<div class="pw-composer" data-streaming={streaming ? "1" : undefined}>
				{pasteOffer && (
					<div class="pw-paste-offer" role="status">
						<span class="pw-paste-offer-label">📋 code paste · {Math.max(1, Math.round(utf8Bytes(pasteOffer.raw) / 1024))} KB{pasteOffer.cleanup ? " · artifacts detected" : ""}</span>
						<button type="button" class="pw-pill" onClick={() => { const o = pasteOffer; if (insertFenced(o.content, o.lang)) onPasteOffer(null); }}>
							{pasteOffer.cleanup ? "Clean & insert" : "Insert fenced"}
						</button>
						<button type="button" class="pw-pill" title={"Attach as a text file chip — the " + (pasteOffer.cleanup ? "cleaned" : "raw") + " text"} onClick={() => { const o = pasteOffer; if (onDeviceText(`pasted-code.${o.lang === "powershell" ? "ps1" : o.lang || "txt"}`, o.content)) onPasteOffer(null); }}>
							Attach as file
						</button>
						<button type="button" class="pw-pill" onClick={() => { const o = pasteOffer; if (insertAtSelection(o.raw)) onPasteOffer(null); }}>Paste as-is</button>
						<button type="button" class="pw-pill pw-paste-offer-x" title="Dismiss — nothing was inserted" onClick={() => onPasteOffer(null)}>✕</button>
					</div>
				)}
				{(textFiles.length > 0 || images.length > 0 || attachNote) && (
					<div class="pw-attach-strip">
						{textFiles.map((f) => (
							<span key={f.path} class="pw-attach-chip" title={f.path}>
								<span class="pw-attach-name pw-attach-link" title={"View " + f.path} onClick={() => onOpenFile(f.path)}>{f.path.split(/[\\/]/).pop()}</span>
								<button
									type="button"
									class="pw-attach-x"
									title="Remove"
									onClick={() => onRemoveTextFile(f.path)}
								>
									✕
								</button>
							</span>
						))}
						{images.map((im, i) => (
							<span key={i} class="pw-attach-chip pw-attach-img" title={`${im.name}${agent.state.model?.input && !agent.state.model.input.includes("image") ? " — current model may not support images" : ""}`}>
								<img src={im.preview} alt={im.name} />
								<button
									type="button"
									class="pw-attach-x"
									title="Remove"
									onClick={() => onRemoveImage(i)}
								>
									✕
								</button>
							</span>
						))}
						{attachNote && <span class="pw-attach-note">{attachNote}</span>}
					</div>
				)}
				<textarea
					ref={taRef}
					class="pw-input"
					placeholder={streaming ? "Generating… (Stop to interrupt)" : "Message pi…"}
					rows={1}
					enterkeyhint={enterSends ? "send" : "enter"}
					value={value}
					onInput={(e) => { draftTouchedRef.current += 1; setValue((e.target as HTMLTextAreaElement).value); }}
					onKeyDown={onKeyDown}
					onPaste={onPaste}
					onCompositionStart={() => (composing.current = true)}
					onCompositionEnd={() => (composing.current = false)}
				/>
				<div class="pw-composer-row">
					<button
						type="button"
						class="pw-pill pw-attach-btn"
						title="Attach workspace files (or paste an image)"
						onClick={onOpenPicker}
					>
						<PaperclipIcon />
					</button>
					<ModelPill model={agent.state.model} onPickModel={() => onPickModel?.()} />
					<EffortPill agent={agent} />
					<div class="pw-spacer" />
					{streaming && serverSide && !pendingSteer && (value.trim() || textFiles.length || images.length) ? (
						<button type="button" class="pw-send pw-steer-send" title="Steer — hold until the current step completes, then send" onClick={() => void send()} hidden={stopping}>
							⏩ Steer
						</button>
					) : null}
					<button
						type="button"
						class="pw-send"
						title={stopping ? "Stop was requested — click again to force it" : undefined}
						onClick={() => void (streaming || stopping ? stop() : send())}
						disabled={!streaming && !stopping && !value.trim() && !textFiles.length && !images.length}
					>
						{stopping ? (streaming ? "Stopping…" : "Stopped") : streaming ? "Stop" : "Send"}
					</button>
				</div>
			</div>
		</div>
	);
}
