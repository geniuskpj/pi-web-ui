# Client — main.tsx, chat.tsx, storage, sync, connectivity

> Updated 2026-12-12 · See also: [architecture.md](architecture.md) (data flows, trust model) ·
[server.md](server.md) (exec bridge, /ws/sync hub) · [terminal.md](terminal.md) (command bridge consumer)

Covers `src/main.tsx`, `src/ui/chat.tsx`, `src/storage.ts`, `src/local-storage-backend.js`,
`src/session-sync.ts`, `src/ui/proxy-stream.ts`, `src/pi-import.ts`, `src/pi-tools.ts`, `src/llm.ts`,
`src/id.ts`, `src/ui/markdown.ts`, `src/ui/file-picker.tsx`, `src/proxy-agent.ts`, `src/diag.ts`.

## Boot (`main.tsx init()`)

1. `?reset-storage`: delete IDB dbs (`pi-web-ui-app-v3`, legacy `pi-web-ui-app`) + clear localStorage →
   redirect. (The `?nosync=1` / `?noproxy=1` flags an older README listed were NEVER implemented — the
   sync client connects unconditionally and proxy state comes from localStorage; they were removed from
   the README on 2026-10-21. Also dead: `system-prompt-dialog.tsx` exists in src/ but is not rendered
   anywhere since the prompt-viewer button was removed.)
2. Theme class before first paint (`theme` = system|light|dark + `.dark` on `<html>`; matchMedia
   listener when in system mode).
3. **fetch monkeypatch** (`src/server-auth.ts`, 2026-10-23): same-API = URL contains `/api/` or
   `/ws/`; attaches `x-pi-web-token` from `localStorage["pi.webToken"]`, then classifies the reply
   into the auth state the shell renders: `ok`, `no-token` (bare 401 → ONE `window.prompt` → store +
   replay), `bad-token` (401 WHILE a token is stored — never prompts in a loop), `host-blocked` (403;
   the banner shows the server's own reason, e.g. "Host/Origin not allowlisted") and `offline`. Both
   used to be SILENT (an empty session list with no message); now an amber banner in the App shell
   (Retry/Settings buttons) plus an inline note in the session dialog explain them.
   **WebSocket patch**: appends `?token=` for `/ws/*` paths (WS cannot set headers) — since
   2026-10-23 the server accepts the query form on `/ws/*` ONLY, so the token cannot leak through
   Referer/browser history/proxy logs on plain HTTP.
4. `piSystemPrompt` = resolvePiSystemPrompt(): `/api/pi/system` → base = wins-flagged WEB_SYSTEM.md or
   SYSTEM.md, + wins-flagged APPEND_SYSTEM.md, joined; offline → undefined (chat default).
5. `piServerTools` = fetchPiServerTools() — must be ready before Agent creation (tools are passed
   synchronously in the constructor; toolsFactory is not used in this UI).
6. Proxy defaults seeded synchronously: `pi.proxyEnabled` (default "1" over http) + `pi.proxyUrl`
   (default `location.origin + "/api/proxy"`).
7. `createAgent()` → render → `sessionSync.connect()` → `pagehide`/`visibilitychange` → flushSession.
8. Background (never blocks paint): `/api/health` status dot, `fetchAndApplyConfig()` (8s timeout) with
   default-model adoption, `?session=` restore (15s timeout).

## Agent lifecycle (`main.tsx`)

- `createAgent(initialState?)`: builds `new Agent` with systemPrompt/model/thinkingLevel/messages/tools
  (undefined-valued overrides filtered so an explicit undefined can't clobber defaults, e.g.
  `tools: undefined` crash), wires `agent.streamFn = createProxyStreamFn()` and
  `agent.getApiKey = createApiKeyResolver(providerKeys)` on EVERY creation (session switches construct
  a new Agent — losing this meant direct/unkeyed calls), subscribes:
  - `message_end|message_update` / server `state-snapshot`: adopt the hub's sticky session title
    (derived from the FULL initial transcript and preserved by compaction); only legacy mirrors fall
    back to the first non-compaction user message. Tail-first windows, ⤒ expansion and the visible-turn
    gate NEVER re-derive it. Lazily mint `currentSessionId = makeId()` (secure-context-safe v4) + URL
    `?session=`; `saveSessionSoon()`.
  - `agent_end`: `flushSession()` + sync push + **idle re-sync** — pi-agent-core flips `isStreaming`
    in `finishRun()` AFTER agent_end listeners, so `agent.waitForIdle().then(notify)`.
- Save pipeline: debounced 1200ms `saveSession()` (refuses deleted ids; requires both a user and an
  assistant message) → SessionsStore.save (data + metadata) → `sessionSync.push(id)`.
- `deleteSessionById`: `deletedSessionIds.add(id)` + clear save timer + clear `currentSessionId` BEFORE
  navigating — a deleted session can't resurrect via the debounce or pagehide flush.
- `loadSession(id)`: flush first; pull local store AND `/api/agent/session/:id`; winner = more
  messages (local authoritative on-device); missing everywhere → prune the metadata entry (self-heal);
  stale server mirror → re-push local; resolve the model object via the config cache (modelId →
  provider models list → local model object → last-used); `createAgent({messages,...})` WITH history.

## chat.tsx — rendering rules

- Final messages (`state.messages`) render text as **markdown** (`renderMarkdownCached` — exact-string
  memo, Map reset at 500 entries); the in-flight `state.streamingMessage` renders **plain text** (never
  mark per-delta). Always render FROM STATE — no delta appends, no clears on `message_end`.
- Sent text-file attachments start **collapsed** (`src/ui/file-attachments.ts` +
  `FileAttachmentDetails`): ordinary prompt text stays visible, while each complete `--- file: … ---`
  fenced block becomes a closed `<details>` with 📄 filename + line count. Expanding shows the exact
  attached contents (bounded scroll), and **the path is a button** (as is **↗ open file**) that opens the
  workspace explorer at that file (`openFileViewer` → `file-picker` in view mode with `initialFile`). The shared
  `inlineTextAttachments()` serializer keeps the agent payload and inline editor verbatim;
  `splitFileAttachments()` changes the VIEW only and leaves malformed/marker-like prose untouched.
  Test: `npm run test:attachments`.
- Thinking parts → collapsible `<details>` (open while streaming), plain text.
- Tool rows keyed by `toolCall.id` (never index); results matched via a `toolCallId → toolResult` map;
  running rows show UI-only partials (cap 4096 chars) replaced-not-concatenated; orphans (no result
  after abort/error) inherit the parent message's stopReason chrome instead of "queued".
- `msgIds` WeakMap gives stable keys across retries/edits so `<details>` collapse state survives.
- Auto-scroll: `stick` ref; user wheel/touch unsticks (programmatic scrollTop fires onScroll — it would
  re-stick and rubber-band during fast streams); re-stick near bottom (<10px).
- 401 flow: on `agent_end` → `waitForIdle()` → inspect ONLY the last assistant message →
  `looksLikeAuthError` (401/403/invalid-key regex) → prompt → store via providerKeys.
- **Display by user turn (2026-10-27, `lib/display-gate.mjs` + `pi.turnWindow`):** the gate hides the
  messages BEFORE the N-th newest user turn, N = Settings → Composer → *Turns visible* (`localStorage
  pi.turnWindow`, default 3, `turnsVisiblePref()`/`setTurnsVisible()` in `chat.tsx` — the setter
  dispatches `pi-turn-window-changed`, ChatView re-gates live from the LAST turn). The gate is a SEQ
  (`gateSeqOfLastTurns`), so a prefix fill cannot invalidate it; `resolveGateSeq(gate, filledFrom,
  msgs, turns)` re-anchors only a gate that points OUTSIDE the loaded window. **A null gate stays null**
  — small sessions (no `sparse` envelope) and full state frames render EVERYTHING. Two user-reported
  bugs came from the opposite rule: `resolveGateSeq(null, …)` used to mean “the last user turn”, so
  every chat was gated (a one-turn session showed a ⤒ button that hid only its system message) and the
  gated view was hardcoded to ONE turn. ⤒ reveals one more turn per click (`prevUserSeq`, from memory
  when loaded, `/range` when not); the button appears only when something is really hidden and reports
  `displayFrom` (in view) and `filledFrom` (not loaded) separately. Test: `npm run test:gate`.
- Retry (2026-10-23): the button delegates to the HUB (`agent.retry()` → `{type:"retry"}` →
  `{type:"retried"}` ack; the run streams as normal agent events). The hub drops the 429/error message
  and calls `agent.continue()`, so the failed model call is re-issued against the SAME transcript: the
  user turn appears exactly once (the old version here called `prompt()` with the last user text, which
  APPENDED a second user message) and tool calls that already completed are NOT re-run; a failed resubmit
  of an ✎ edit keeps its parked version. The `?local=1` in-browser loop mirrors the semantics locally
  (`agent.continue()` + the dangling-toolCall repair — tool_use without tool_result is invalid for
  Anthropic/OpenAI-style APIs).
- Auto-retry (2026-10-23; backoff updated 2026-12-06): Settings → Retry (default ON, `localStorage
  pi.autoRetry`), pushed after every attach (`{type:"set-auto-retry"}`). Only transient failures are retried
  (429/rate-limit/quota/5xx/network). Default = 5 attempts with waits of 3s/6s/9s/10s/30s, plus 10–20%
  jitter (max 5s); Retry-After wins up to 5 min. Attempts/base delay are editable (custom bases use exponential backoff).
  The counter resets on success/user action; auth/context-overflow errors are never retried. Progress shows in the runtime preview ("retrying (2/5)…").
- Composer: Enter=send / Shift+Enter=newline, IME-safe (isComposing/229), draft persisted
  (`pi.web.draft`), auto-grow ≤200px, Send↔Stop with text labels, `sending` ref + a ≤1s busy-wait for
  `isStreaming` as the double-send guard. Attachments: text files inlined as fenced blocks with a fence
  longer than any inner backtick run + `--- file: path ---` markers (collapsed in the sent bubble;
  clicking the path or **↗ open file** re-opens the explorer); images via the `images` param (MIME allowlist
  png/jpeg/gif/webp, 8MB cap, max 4; text max 6); empty
  text + images → single space (Anthropic rejects empty text blocks); failed sends restore draft AND
  attachments.
- Usage bar: last-call context % (prefers `usage.totalTokens`, else the 4-way sum; labeled "last-call"
  because provider usage shapes differ) + session totals ↑↓$.

## Find (chat + file viewer, 2026-10-28)

**Chat** (`ui/find.tsx` + `chat.tsx`, `Ctrl/Cmd+F` or the header 🔍): the bar queries
`GET /api/agent/session/:id/search` (server-side, whole session — see [server.md](server.md) §Find) and lists
each hit as **role badge + turn + 1–2 lines of context** with the match marked by `<mark>` — the ONLY place
the app draws one (markdown input/memoization is never touched).

- **Seq-keyed, never index-keyed**: a prefix fill PREPENDS `state.messages`, so a hit is addressed by its
  absolute seq (`data-seq` on the `.pw-anchor` wrapper) and re-resolved at jump time.
- **Jump**: in the live window (and not behind the display gate) → `highlightSeq` outline + `details`
  opened + `scrollIntoView`, auto-scroll pinned off. Otherwise a **read-only PEEK sheet**: the loaded slice
  when the hit is already in memory, else ONE `/range` fetch (`ProxyAgent.peekRange` — fetch + gunzip +
  header-validated, **never spliced** into `state.messages`; `fillWindow` would have to prepend up to the
  hit and then mount everything behind the gate). The peek says `seq a–b · read-only peek · not in the live
  window`; hits are steppable with Enter/Shift+Enter and the sheet closes with Esc.
- **Staleness**: the response's `rewriteSeq` is compared with `state.sparse.rewriteSeq` — a rewrite
  (edit/retry/restore/compact) marks the list dirty (“search again”); appends never invalidate it. A
  mirror-only (`source: jsonl`) list is marked dirty as soon as the hub attaches. A session switch clears
  everything (and the query).
- **Honest status line**: `N matches · live transcript|saved mirror · M messages · K searched` (+`truncated`).
  Searches `user`+`assistant` text only (tool output/thinking excluded in v1).
- Ctrl/Cmd+F keeps the browser's native find when text is SELECTED in a field; otherwise it opens the bar.
  The debounce is IMPERATIVE (a `setTimeout` in the input handler) — a deps-array effect silently did not
  re-run in the live app during verification.
- `window.__piFind` exposes the bar's state for debugging (like `__piGate`/`__PI_PROVIDERS`).

**File viewer** (`ui/file-picker.tsx`): **ONE search box with a Name / Contents mode switch** (two stacked
inputs were the "not good" part — sonnet review 2026-10-28); switching preserves each query, and switching TO
Contents re-runs what is already typed. Contents searches the CURRENT directory on the server; the left pane
switches to grouped results (`path (n)` + `line: text` with `<mark>`), the active hit is highlighted, and the
status line sticks to the top of the scroller. Clicking a hit opens the file **at that line**; the preview head
gains a `n / m matches in file` stepper (▲▼ + ✕, Enter/Shift+Enter while the box is focused) and a warning when
the hit is past the 120k-char preview (never a silent landing at the end). `jumpTo()` carries the file's FULL
path (`selPath`), so a hit from another directory previews/attaches correctly (`attachSel()`).

**Per-line preview rendering** (`ui/line-split.ts`, user report 2026-10-28: "a bug in highlighting lines ui"):
the hit line used to be an absolutely positioned BAND whose `top` came from the CSS line-height against the
scroll container's padding box — off by the `<pre>`'s own padding, drifting with the sticky gutter, and
impossible in the PROSE preview (no `<pre>` at all: a hit in a `.md`/`.txt` jumped nowhere). Every source line
is now its own element (`<div class="pw-code-line" data-line="N">`, or `.pw-prose-line` for prose, both with a
min-height so blank lines keep their row), built with ONE `innerHTML` write per file (`codeLinesHtml`, rebuilt
on a jump so the hit carries `.pw-code-line-hit`) — the jump is then `querySelector('[data-line]')` +
`scrollIntoView`, exact for code and prose alike. hljs spans that CROSS newlines are closed/re-opened per line
by `splitHljsLines` (block comments, template literals) so the markup stays well-formed and copy still works.

**Input-driven work is IMPERATIVE here, not a deps-array effect** (measured 2026-10-28, see
[lessons.md](lessons.md) → "A deps-array useEffect can run with a stale closure"): both the chat find bar and
this viewer search debounce inside the input handler with a `setTimeout` ref. A `useEffect(..., [q])` ran with
the PREVIOUS query (Preact commits hook `_args` at diff time and the afterPaint flush invokes the previous
render's callback), so the search fired for the wrong text or not at all.

**Theme** (`ui/theme.ts`): `readTheme()/applyThemeClass()/setTheme()` own the `theme` key + `.dark` class; the
header cycle button is gone (user request) and Settings → Appearance holds the select. The shell only applies
the class at boot and follows the OS while `system` is selected.

**Mobile chrome**: `@media (max-width: 800px), (pointer: coarse)` tightens the header — 32px buttons, zero flex
`gap`, 4px padding (the visible spacing was the BUTTON's own slack, not the gap; `pointer: coarse` covers a
phone browsing in desktop mode).

## Model selector (`ui/model-selector.tsx`)

Reads `window.__PI_PROVIDERS` (pi-import.ts, `pi.modelsCache`) — the SERVER's merged catalog
(`lib/pi-catalog.mjs`; see [server.md](server.md) §Provider catalog), which now includes providers added
in `.pi/models.json` and providers that only exist in `auth.json`. Every OPEN re-fetches
`/api/pi/config` (async, `cfgTick` bumps the memo) so a hand-edited models.json is visible without a
reload, and the group header appends `· custom` (origin `models.json`) / `· no key` (keyless provider) /
`· +N from provider` (ids discovered from the provider's own `/models`, `discovered: true` → each row gets a
`new` chip). Boot and picker-open requests can overlap: `fetchAndApplyConfig()` is LATEST-REQUEST-WINS, so
an older response cannot replace newer discovered models in memory/localStorage. A `hidden (no key)` footer
lists providers the UI cannot run, with reasons.

Thinking-effort options in the composer and Settings share `lib/thinking-levels.mjs` with the hub. A
model's `thinkingLevelMap` hides levels mapped to `null`; omitted `off`…`high` levels stay available,
while `xhigh`/`max` need an explicit provider string. With NO map the web UI keeps its existing six
choices (`off`…`xhigh`). Model switches and restored sessions clamp an unsupported saved level to the
nearest supported one, and the hub applies the same rule to direct changes.

## Data use: the image pipeline (2026-10-25 — model + wiring contract)

**THE MODEL (user design, 2026-10-25):** the browser ENCODES every image (resize + webp/jpeg); only
the encoded bytes are ever stored, as **binary** — never the raw original, never base64. The server
keeps those bytes in the content-addressed media store (`data/media/<hash[0..1]>/<hash>`, disk-backed
so a restart keeps them) and produces **base64 only when the LLM request is built**
(`hydrateImageData`, at the one place a provider is called). Fetching a preview needs no decoding in JS:
`<img src="/api/agent/session/:id/media/:hash">` and the browser decompresses any `Content-Encoding`.

Two routes carry it: **`POST /api/agent/session/:id/media`** (body = the encoded image, `Content-Type`
= its mime → `{hash, mimeType, bytes, encodings}`) and **`GET …/media/:hash`** (binary out; br/gz only
when a stored variant pays — measured 0% for image formats, see
`tests/image-compression.test.mjs`). The transcript then carries `{type:"image", mimeType, hash, bytes}`
and a warm attach costs hashes instead of megabytes.

**Retention (Settings → Data use → *Image storage*, `pi.imageRetention`):** *server* is the DEFAULT — the
encoded bytes are persisted in the disk store, so any device can render them and a retry/fork/re-run
still reaches them. *browser* keeps the bytes on the device: the upload then carries
`x-pi-media-retention: browser`, the server stores them **in memory only** (`persist: false`) and forgets
them on restart, and the browser is the source of truth (it must re-upload when the server needs an old
image again). Both modes are one header apart, so switching later costs nothing.

**No gz/br for images** (user decision 2026-10-25): measured ~0% on webp/jpeg/PNG (a brotli pass is even a
few bytes bigger), so neither the store nor the media route compresses anything — one artefact, the
encoded binary. The JSON/NDJSON paths keep their generic >2KB gzip gate, which is what pays when a legacy
session still carries base64.

### The client hop (LIVE since 2026-10-27)

`ProxyAgent.setDataReduction(cfg)` exists, and the ATTACH handler re-pushes the stored levels on every
(re)attach (next to `pushAutoRetrySetting`), because the hub's config is PER CONNECTION — a reload used to
drop it and the whole feature read as "the setting does nothing" (report.md B1). Hub `note` frames now
reach the composer chip through `agent.onNote`, and they no longer settle a pending prompt/steer reply
(M1). The recalled images of ✎-edit AND Stop are hydrated before they go back into the composer (L1).

**Latency (2026-10-27):** the visible cost of coalescing is the FIRST chunk, not the total. Every preset
therefore carries `firstBytes` (thinking 64B, answer 32B, tool 512B): the first chunk of a block is
released immediately (like live streaming), everything after it is coalesced, and the idle rule + the
hard ceiling are driven by a per-socket 250ms tick on the server (`stream-reduce.mjs` `tick()`), so a
slow provider can no longer leave held text invisible past the ceiling (report.md H2). Measured: the
first text of a reasoning block now arrives +0.08s after the live baseline (was +1.6s), with the worst
chunk still bounded at 1.6s.

### What is still to wire (`src/ui/chat.tsx`)

Settings → **Data use** stores two LEVELS and prints their resolved parameters:
`pi.imageLevel` (`auto` · `high` · `medium` · `low` · `none`) and `pi.thinkingLevel`
(`auto` · `paragraph` · `turnEnd` · `none`), plus advanced overrides (`pi.imageMaxEdge`,
`pi.imageMinEdge`, `pi.imageMaxBytes`, `pi.imageQuality`, `pi.textLevel`, `pi.toolLevel`). All keys live in
`src/ui/data-settings.ts` (the `pi.autoRetry` pattern: read on render, written on change, pushed to the
hub through the optional `agent.setDataReduction()`).

Every DECISION is pure and tested (`lib/data-reduction.mjs` → `resolveDataReduction()` /
`planImageTransform()` / `planResizeTarget()`; `lib/thinking-flush.mjs` → `resolveThinkingPolicy()` /
`resolveStreamPolicy()`; pinned by `tests/data-reduction.test.mjs` and `tests/thinking-flush.test.mjs`).
The IMAGE half is enforced in the composer: `src/image-encode.ts` (the pixels) + the pure planner
(the decisions). `tests/data-reduction.test.mjs` §I1 pins the wiring.

### Where the bytes are born (`src/ui/chat.tsx`)

Every add path funnels through **`addAttachment(name, src, { encode })`** — one place that decides,
encodes, uploads and pushes the chip:

| step | code (names are the anchors — line numbers drift) | what happens now |
|---|---|---|
| file/folder picker | `addPicked(f)` — the picker fetches `{kind:"image", base64, mimeType}` (8MB cap, token always required) | `base64 → Blob → encodeForModel()` → `POST …/media` → `{hash, mimeType, bytes}` |
| clipboard paste | `onAddImage(name, file, mimeType)` — the paste handler hands over the **Blob** | same funnel; a 12MP paste is never materialised as base64 in the handler |
| steer/stop recall | `onAddImage(..., im.data, im.mimeType, im.hash)` | the hash travels along, `encode: false` — the bytes are already on the server, nothing is re-encoded or re-uploaded |
| restored message attachments | `onRestoreAttachments(files, imgs)` (edit/regenerate) | hydration only — **never re-encode** (same rule as above) |
| chip render | `<img src={im.preview}>` | `preview` = `data:` URL of the **encoded** bytes (≤ the level's byte cap, not the original) |
| pre-send guard | `imageBytes > 12MB → note(...)` | sums `im.bytes` (the encoded size) with a `data.length * 0.75` fallback |
| send | `images.map(...)` → `agent.prompt(text, imgs)` | `{type:"image", mimeType, hash, bytes}` when uploaded, else `{data}` — so no base64 travels up, none is in the transcript, none is in the session file |

A failed upload (offline, older server) keeps the base64 and the inline path still works — the composer
never loses an image because of the transport.

### `src/image-encode.ts` (the browser half)

`encodeForModel(file, policy = resolvedImagePolicy())` → `{ blob, mimeType, bytes, width, height, resized, note }`
and `uploadImage(blob, mimeType, sessionId)` → `{ hash, mimeType, bytes } | null`. The SIZE comes from
`lib/image-dims.mjs` (pure header parser: PNG/JPEG/GIF/WebP/BMP, no decoder), which is what lets the
resolution cap bind without materialising anything. Order matters:

1. **Decide before decoding.** `mode: "original"`, a `PASSTHROUGH_MIME` format (svg/gif/heic…), or an
   image that satisfies BOTH budgets *as measured from the header* returns the original **without
   touching a decoder** — a screenshot never materialises, and a small-but-5000px-wide PNG is still
   caught (the pure planner checks both budgets; the header is what makes that possible without pixels).
   A file whose header cannot be read (exotic/truncated) falls back to the byte budget.
2. **One capped decode.** `createImageBitmap(file, { imageOrientation: "from-image", resizeWidth: min(cap, width) })`:
   a single axis preserves the aspect ratio, so a 12MP photo is never fully materialized (the
   low-end-iOS OOM trap) — and because a resize axis is a *target*, clamping it to the header width is
   what stops a narrow source from being upscaled. EXIF orientation is applied by the decoder, so the
   bitmap's dims are the oriented ones and `planImageTransform` gets them with `orientation: 1`.
3. **Plan, then draw.** `planImageTransform({ mimeType, bytes, width: bmp.width, height: bmp.height }, policy)`
   returns the exact target + quality (`planResizeTarget`, byte cap + resolution cap + floor, quality
   ladder). The canvas draws the bitmap into that target (one scale factor, both axes).
4. **webp, then jpeg.** `convertToBlob`/`toBlob("image/webp")` first; a browser that answers with a
   non-webp type (Safari, old Chrome) gets the jpeg retry. JPEG is only the fallback — it flattens alpha.
5. **Replace the original when the encode is smaller** — or when the source was over the RESOLUTION cap
   and the result at least fits the byte budget (the resolution cap is about what the model sees, so it
   wins over a few kilobytes). Anything else, and any failure, returns the ORIGINAL blob: the composer
   never loses an image, and `note` (the plan's reason, or "couldn't decode…") lands in the attach note.
6. **Upload binary.** `POST /api/agent/session/:id/media` with `mediaUploadHeaders()` (`Content-Type` +
   `x-pi-media-retention` from the localStorage setting) and the token for non-loopback peers. `null` on
   any failure, and the caller keeps the base64 fallback.

Notes worth keeping:

1. **Never re-encode an attachment that came from a transcript** (restore, steer recall, stop recall): the
   model already saw those exact bytes; a retry must resend the same image, not a re-compressed one.
2. **The 4-image cap is applied after the plan** (`MAX_IMAGE_ATTACH`): a file that passes through
   (HEIC/exotic) still counts as one, but a file the plan drops must not consume a slot.
3. `imageLevel: "none"` means **do not decode at all** — zero cost, original bytes (the escape hatch).
4. Passthrough is **never silent**: `note(plan.reason)` puts it in the composer's attach note
   (HEIC on Chrome, SVG/GIF, tool screenshots, undecodable).
5. EXIF: `createImageBitmap` returns *oriented* dimensions, so pass the bitmap's dims + `orientation: 1`
   to `planImageTransform`; if you plan from metadata read before decoding, pass the raw dims + the EXIF
   orientation (the pure layer swaps the axes for 5–8).
6. Alpha: WebP keeps it, JPEG flattens onto white — that is why JPEG is only the runtime fallback
   (Safari / old Chrome return a non-webp blob).
7. Encode **on add**, not on send (≤4 images, bounded work; the send stays instant). The chip preview is
   the `data:` URL of the ENCODED bytes — one extra in-memory copy, rooted out when the attachment is
   removed or sent (`URL.createObjectURL` was the alternative, but every drop path would have to revoke).
   Because the work is async, `addAttachment` keeps a `pendingAttach` count and `send()` WAITS for it
   (bounded, 15s) and then reads the LIVE list through `getImages()` — otherwise a fast Enter after a
   paste would send the turn without the photo (grok review 2026-10-28). The 12MB pre-send guard counts
   INLINE payloads only: it protects the WS frame, and a hash-only part is a few dozen bytes.
8. The upload knows nothing about the session policy: the retention HEADER is what makes the POST
   memory-only, and the same choice is pushed over the WS so the hub's own writes agree (see `server.md`
   §Retention).

## Subagents in the UI (plan-subagents.md M3)

Two components, one source of truth (`src/ui/peer-store.ts`, fed by the server's `peers` snapshot +
`peer` deltas):

* **`PeerStrip`** (`src/ui/peers.tsx`) — a chip per peer under the composer: `role · status · elapsed ·
  current tool`, a `■` Stop on a running chip, `Stop all` when more than one runs, and an `at capacity`
  hint when the concurrency cap is reached. Clicking a chip opens the panel. The elapsed time ticks
  client-side (one 1 s interval) — the server is not asked to re-send it.
* **`PeerPanel`** — the peer's OWN session, attached with a SECOND `ProxyAgent` (`pa.connect()`), so the
  page's main agent keeps owning the route's session. It renders the child's messages through the shared
  markdown renderer (roles + tool rows are compacted by `peerEntries()`), offers Stop / Retry, a Steer
  box while the peer runs, and `open` (a new tab on `/s/<childId>`) for the full transcript with the
  normal chat chrome. Control always goes through `agent.controlPeer(...)` → the WS `peer` verb → the
  same hub operation a session uses.

The `subagent` tool row gets a `↗ peer transcript` button (the same affordance the bash row has for the
terminal dock) whenever the result's frozen `details` carry a `peerId`.

**The UI never guesses.** A delta updates the list only after the server sent it; a terminal status can
never be resurrected by a late progress frame (`peer-store.applyPeer`); a session switch clears the list
(a chip from the previous session would be a lie); and the agent resets its peer view on every attach.

## Session loading (tail-first) + IndexedDB cache

The server decides TRANSFER sizes, the client decides DISPLAY granularity.

- **Wire compression**: the full session `GET` gzips bodies >2KB; WS state frames use permessage-deflate
  (`PI_WEB_WS_DEFLATE=off` disables).
- **Tail-first attach**: a client advertising `tailFirst` gets only the last ~1MB of serialized messages
  plus a sparse envelope (`{fromSeq, messageCount, rewriteSeq, rewrittenFrom}`); small chats attach fully.
- **`GET /api/agent/session/:id/range`** serves a seq window (`fromSeq`/`toSeq`, or `tailBytes=`) as raw
  `application/gzip` NDJSON — the same bytes go into IndexedDB and through `DecompressionStream` on read.
  The 1MB cap keeps the HIGH end (windows stay adjacent to the loaded tail) and aligns the start down to a
  user turn. Identity headers: `X-Session-Mutate-Epoch`, `X-Session-Message-Count`, `X-Range-From/To-Seq`,
  `X-Rewritten-From` (chunks strictly below it survive rewrites).
- **Aligned windows**: `/range` windows and live-written chunks share one 64-message boundary
  (`lib/chunk-window.mjs`, imported by both sides), and the attach takes the client's cached reach (`haveTo`)
  so a covered tail is not re-sent (measured: 1.49MB → 0 bytes, the prefix comes from IndexedDB; a miss falls
  back to `/range`).
- **IndexedDB cache** (`pi-session-cache`, schema v2): per-chunk gzip blobs keyed
  `[sessionId, rewriteSeq, fromSeq]` + a coverage record per generation. Miss-set = interval diff. LRU 200MB
  (superseded generations first). A rewrite never erases: the new generation is a fresh key space, the old one
  is collected by `sweepStale()` (5-minute grace, 30-day hard TTL) on attach and tab focus. Live
  write-through: the attached tail and every later turn are stored as they arrive, the remnant rewritten in
  place on `agent_end`/idle/tab-hide. Wedge-proof: lazy open, 2s timeout per op (timeout = MISS), 3-failure
  circuit breaker, per-session serialized writes, server fallback always available.
- **Rewrite invalidation**: every rewrite (✎ edit / 🕘 restore / retry tail-drop / compact) bumps
  `rewriteSeq` and records `rewrittenFrom`; cached chunks below it survive and the client validates the
  generation on every read.
- **Display by user turn**: sparse sessions render the last N turns (Settings → Composer → *Turns visible*,
  `pi.turnWindow`, default 3); ⤒ reveals one more per click (memory or `/range`). Small chats render fully.
- **Transfer policy**: `navigator.connection` (saveData/effectiveType/type) decides — fast links warm the
  whole body into IDB in the background, metered links stay manual. Server fallback: `/api/health.netClass`.
- **UI**: the session list shows each session's IDB footprint; the alive-sessions dialog has 🧹 clear (safe
  during a live run — the cache is read-only data, in-flight writes are dropped by a generation guard).

Measured: gzip chunk-ratio penalty nil; per-chunk decompress 3.4–5ms; a warm 7.3MB reopen = zero network.
Full analysis in `pr-idb.md`.

## Storage (`storage.ts` + `local-storage-backend.js`)

- `LocalStorageBackend`: synchronous localStorage replacement for a wedged-IDB history. Layout:
  `<dbName>:<store>:<key>` + a per-store `__keys` index JSON; values live in a memory Map hydrated per
  store on first access; quota errors → evict the largest OTHER session once and retry → else keep in
  memory only (the server mirror is durable). `getAllFromIndex` = scan + sort by field (not a real
  index). `transaction()` is a plain sequential shim. `getDB()` throws (raw IDB is banned).
- `ProviderKeysStore`: localStorage `pi.key.<provider>` is the CANONICAL fast tier (get/has read it
  first; set/delete mirror it; list() unions both sources). Rationale: the IDB key read hung on some
  devices; the pre-send key check must be instant.
- **Settings → API keys now drive the SERVER catalog too (2026-12-06)**: typing a key (`add`/`replace`)
  posts `POST /api/pi/key-set` (token-required) which writes `.pi/auth.json` atomically and refreshes
  the provider catalog — so the provider and its models appear in the picker immediately (before, keys
  were browser-only and the provider stayed "no key configured"). `remove` posts `POST /api/pi/key-remove`
  and the provider drops out of the picker into the "hidden (no key)" footer. Both calls re-run
  `fetchAndApplyConfig()` so the picker refreshes without a reload. The key is never logged or echoed
  by the server. Duplicate display names are collapsed client-side. Plain Gemini chat uses Google's
  OpenAI-compatible endpoint; tool turns switch to native generateContent to preserve thoughtSignature
  and avoid the 400 "missing thought_signature" error.
- `SessionsStore`: bodies in `sessions`, metadata in `sessions-metadata`; save/delete via the tx shim;
  `updateTitle` bumps `lastModified` in BOTH stores (re-sort + server sync).

## Session runtime status (fable5, 2026-10-21)

`session-sync` keeps a VOLATILE `runtimeMap` (id → {status, startedAt, turn, currentTool, lastText,
pendingPrompts, clients, seq}) fed by `{type:"runtime"}` delta frames (applied immediately, bypassing
the 5s metadata throttle; seq-guard: stale frames dropped, idle deletes) and FULL-REPLACED from the
embedded runtimes inside every "sessions" frame (restart/reconnect hygiene). `onRuntime(cb)` fires
immediately; `seedRuntime()` ingests a REST /api/sessions boot snapshot. `syncHealthy()` reports
whether the sync socket is OPEN — the runtime map is live only then. Consumers: session-list
(live rows pinned top, badge, preview), main.tsx header activity button + resume banner +
document.title, and the AliveSessionsDialog (below).

## Alive sessions dialog (`src/ui/alive-sessions.tsx`, 2026-10-21)

Dedicated live view of sessions with a RUNNING or ERROR server-side run (the full session list
still shows everything). Header activity button (heartbeat icon) — the badge counts alive sessions
EXCLUDING the current one ("other stuff needs me"), red when any error; the DIALOG lists ALL alive
incl. current. Rows are derived from the runtime map on every render (stable sort: error → running
→ done, startedAt desc — rows only reorder on status transitions, so Kill targets don't jitter);
a 1s tick re-renders elapsed time. Titles resolve metadata.title → runtime.lastText tail →
`Session <id8>`; metadata is fetched on open and re-fetched (throttled 3s) when an unknown
sessionId appears. Row click navigates (`loadSessionById`); the CURRENT session's row just closes
(no reload). Kill = two-stage inline confirm (Kill → "Confirm?" for 3s → `POST /api/agent/abort`)
→ "stopping…" until the runtime frame flips; abort failures are SILENT (the run may have finished
naturally in the same instant); error rows have no kill (nothing in-flight) but stay clickable.
A row whose run finishes while open lingers 2s as "✓ done" (grace map), then drops. Footer shows
live/paused via `syncHealthy()`. (Server-side counterpart: every runtime emission advances the hub
seq — see docs/server.md — so runtime-only deltas are never dropped by the stale-frame guard.)

## Session sync (`session-sync.ts`)

- Push coalescing: one in-flight put per id; new pushes during flight mark `pushDirty` → re-push after.
  Closed socket → `pendingPushes` set, flushed on open (with 0–400ms jitter after mass reconnect).
- Pull: explicit `getSession(id)` with 6s timeout; responses only fulfill waiters (never auto-write).
- Metadata merge (`sessions` broadcasts): throttled to 5s, `merging` guard (no overlapping passes),
  tombstones (`sync-tombstones` in settings, 30-day TTL) suppress deleted ids reappearing from other
  devices, per-id lastModified comparison, writes via the backend directly.

## Connectivity (`ui/proxy-stream.ts`)

- `shouldUseProxyForProvider`: zai/openai-codex/nvidia/unknown → proxy; anthropic only for
  `sk-ant-oat*` or JSON config keys; openai/google/groq/openrouter/cerebras/xai/ollama/lmstudio → direct.
- `applyProxyIfNeeded`: **clone-before-proxy** — returns a NEW model with
  `baseUrl = proxyUrl + "/?url=" + encodeURIComponent(model.baseUrl)`; never mutates the catalog model.
- `createProxyStreamFn`: proxy URL from localStorage-first getter → `streamSimple(target, ...)`.
- `createApiKeyResolver`: `pi.key.<provider>` → backend store → `POST /api/pi/key` raced with a 5s
  timeout, then a bounded second wait (8s) on the server promise only — a hung endpoint cannot hang the
  run. Resolved keys are mirrored back to `pi.key.*`.
- `looksLikeAuthError`: `/\b40[13]\b|unauthorized|forbidden|invalid[ _-]?(api[ _-]? )?key|api key|authentication/i`.

## Server tools bridge (`pi-tools.ts`)

`GET /api/exec/tools` once at boot (8s timeout, cached) → tool defs with an `execute()` that POSTs
`/api/exec/tool` (`{tool, params, stream}`; client abort signal forwarded). Streaming tools (bash):
parse NDJSON incrementally (buffer partial lines across chunks), `{type:"partial"}` →
`onUpdate(partialResult)`, `{type:"result"}` → final; stream ending without a result → isError result.
Non-stream JSON normalized to `{content:[{type:"text",text}]}`.

## Message conversion (`llm.ts`)

`defaultConvertToLlm` vendored (module-private upstream): keeps only user/assistant/toolResult roles
(toolResults MUST survive so the model sees tool errors). `customConvertToLlm` first rewrites
`system-notification` → user message wrapped in `<system>...</system>`.

## Secure-context fallbacks (`id.ts`)

`makeId()`: `crypto.randomUUID` → `getRandomValues`-built RFC4122 v4 (randomUUID is secure-context-only;
the app is served over plain-http LAN IPs). `copyText()`: async Clipboard API → hidden-textarea
`execCommand("copy")`.

## Markdown / XSS (`ui/markdown.ts`)

marked GFM + breaks; custom `code` renderer: fence info-string whitelisted (`/^[a-zA-Z0-9_+#.-]+$/`,
only the first token), hljs only if the language is registered and input ≤ 20KB (ReDoS guard), else
`escapeHtml`. Sanitize with DOMPurify `FORBID_ATTR: ["style","id","name"]` (no inline styles, no DOM
clobbering); afterSanitizeAttributes hook forces `target=_blank rel="noopener noreferrer nofollow"` on
links. Never throws (fallback = escaped source).

## File explorer (`ui/file-picker.tsx`)

Two panes: left = `/api/ws/files` listing (dirs first, files by mtime desc, name filter), right =
preview via `/api/ws/file` (cached per path; generation counters `loadGen`/`selectGen` supersede stale
responses). Preview cap 120KB chars; text attach cap 512KB (images exempt, server caps 8MB); prose
extensions (md/txt/log) render as flow text, code files as hljs-highlighted `<pre>` with a sticky
line-number gutter (no wrap so the gutter stays aligned). Multi-select checkboxes → sequential batch
attach. `initialFile` opens at a file: load its parent dir, then `select(entry, dirOverride)` with the
FRESH dir (the closure `path` is stale until the next render — the first-click bug). Last dir
persisted (`pi.filePickerDir`) with root fallback if it vanished.

## Server-side agent adapter (`proxy-agent.ts`, DEFAULT chat path since 2026-10-21)

State mirror of pi-agent-core's event application (message_start/update → streamingMessage, message_end
→ push, tool_execution_start/end → pendingToolCalls set copies, agent_start/end → isStreaming; partials
(`tool_execution_update`) flow to chat.tsx's UI-only map via the event subscription). One WS with
generation-guarded reconnect (exponential + jitter), subscribe-first attach semantics server-side,
`whenReady` polling, `waitForIdle` with a 5min cap, follow-ups via `prompt()` → WS (`prompt` now also
accepts `images`). `serverSide = true` flag drives the client behavior differences (no browser key
prompt, no key-replacement 401 flow — keys live in `.pi/auth.json` on the server). The browser ALSO
saves the mirrored transcript locally (session list stays instant offline) while the hub persists the
authoritative JSONL copy server-side after every turn.

## Diagnostics (`diag.ts`, `diag-panel.tsx`)

2000-entry ring buffer with weighted levels (`?log=` / panel sets the level; localStorage
`pi.logLevel`), warn/error always mirrored to console, trace ids, FAB drawer with warn/error filters,
"Copy Diagnostics" (client + `/api/debug/state` server snapshot), `buildId` parsed from the script tag.
