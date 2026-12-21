# Client — browser runtime and UI reference
Updated 2026-12-21

This document covers browser startup, chat and workspace UI, attachments, session state, connectivity, and diagnostics. See [architecture.md](architecture.md) for the module map, data flows, and trust model.

## Boot

`init()` in `src/main.tsx` starts the client:

1. Handle `?reset-storage`. Delete the IndexedDB databases `pi-web-ui-app-v3` and `pi-web-ui-app`, clear localStorage, and redirect.
2. Apply the [theme](#theme-and-mobile-chrome) before first paint.
3. Install the browser auth hooks in `src/server-auth.ts`.
4. Resolve `piSystemPrompt` with `resolvePiSystemPrompt()`. `/api/pi/system` supplies the selected `WEB_SYSTEM.md` or `SYSTEM.md` base and the selected `APPEND_SYSTEM.md`, as indicated by their `wins` flags. Join the base and append text. Offline, return `undefined` so chat uses its default.
5. Populate `piServerTools` with `fetchPiServerTools()`. Finish before constructing the agent: the constructor takes tools synchronously, and this UI does not use `toolsFactory`.
6. For `?local=1`, seed the [proxy defaults](#connectivity-local1-only) synchronously.
7. Call `createAgent()`, render, and call `sessionSync.connect()`. Flush sessions on `pagehide` and `visibilitychange`.

Background work does not block paint: `/api/health` updates the status dot, `fetchAndApplyConfig()` adopts the configured default model (8s timeout), and `?session=` restores a session (15s timeout).

### Browser-to-server auth

The fetch wrapper in `src/server-auth.ts` treats URLs containing `/api/` or `/ws/` as API requests. It attaches `x-pi-web-token` from `localStorage["pi.webToken"]` and classifies the result:

| State | Client behavior |
|---|---|
| `ok` | The request is authorized. |
| `no-token` | A bare `401` triggers one `window.prompt`. Store the supplied token and replay the request. |
| `bad-token` | A `401` with a stored token does not trigger a prompt loop. |
| `host-blocked` | A `403` surfaces the server's reason, such as “Host/Origin not allowlisted.” |
| `offline` | The server could not be reached. |

The shell shows auth or connectivity problems in an amber banner with Retry and Settings actions. The session dialog also shows an inline note. The WebSocket wrapper appends `?token=` on `/ws/*` because browser WebSockets cannot set request headers. The server accepts query tokens only on WebSocket paths. This web token is distinct from the provider keys used for model calls.

### Theme and mobile chrome

- `readTheme()`, `applyThemeClass()`, and `setTheme()` in `src/ui/theme.ts` own the `theme` preference (`system`, `light`, or `dark`) and the `.dark` class on `<html>`. The shell applies the class at boot and follows `matchMedia` changes while `system` is selected. Change the preference in Settings → Appearance.
- The header uses 32px buttons, zero flex gap, and 4px padding under `@media (max-width: 800px), (pointer: coarse)`. The coarse-pointer rule also covers phones browsing in desktop mode.

## Default agent: `ProxyAgent`

`ProxyAgent` in `src/proxy-agent.ts` is the default chat path. `serverSide = true` tells the UI not to prompt for a browser provider key or run the local provider-key replacement flow. Model calls use server credentials. The browser saves a local mirror for fast offline session lists; the hub saves the authoritative JSONL after each turn.

| Events | Mirrored client state |
|---|---|
| `message_start`, `message_update` | Update `streamingMessage`. |
| `message_end` | Append the completed message. |
| `tool_execution_start`, `tool_execution_end` | Publish copies of the `pendingToolCalls` set. |
| `tool_execution_update` | Send partial output to the UI-only map in `src/ui/chat.tsx`, through the event subscription. |
| `agent_start`, `agent_end` | Update `isStreaming`. |

- The adapter uses one WebSocket with generation-guarded reconnects, exponential backoff, and jitter. Attach is subscribe-first on the server; see [server.md](server.md) for the hub protocol.
- `whenReady()` polls for readiness. `waitForIdle()` has a 5-minute cap.
- `prompt(text, images)` sends turns and follow-ups over the socket. It accepts image parts as well as text.

## Agent and session lifecycle

`createAgent(initialState?)` in `src/main.tsx` selects the default adapter or the in-browser agent for `?local=1`.

- **Local construction:** Pass `systemPrompt`, `model`, `thinkingLevel`, `messages`, and `tools` to `new Agent`. Filter out `undefined` overrides so defaults survive. Install `createProxyStreamFn()` and `createApiKeyResolver(providerKeys)` on every local agent, including agents created on session switches.
- **Message updates and snapshots:** On `message_end` / `message_update` or a server `state-snapshot`, adopt the hub's sticky title. It comes from the full initial transcript and survives compaction. Legacy mirrors may fall back to the first non-compaction user message. Tail-first loading, older-turn expansion, and the display gate do not re-derive it. Lazily mint `currentSessionId` with `makeId()`, set `?session=`, and call `saveSessionSoon()`.
- **End of run:** On `agent_end`, call `flushSession()` and push sync. Re-notify after `agent.waitForIdle()`: pi-agent-core's `finishRun()` clears `isStreaming` after `agent_end` listeners execute.
- **Save:** Debounce `saveSession()` by 1200ms. Reject deleted IDs and require both a user and an assistant message. Write the body and metadata through `SessionsStore.save()`, then call `sessionSync.push(id)`.
- **Delete:** `deleteSessionById()` adds the ID to `deletedSessionIds`, clears the save timer, and clears `currentSessionId` before navigating. Neither the debounce nor a page-hide flush can resurrect the session.
- **Load:** `loadSession(id)` flushes first, then reads the local store and `/api/agent/session/:id`. Prefer the copy with more messages; the local copy is authoritative on-device. Prune the metadata if neither copy exists. Re-push local data if the server mirror is stale. Resolve the model from its ID via the cached provider model list, then the local model object, then the last-used model. Pass the history to `createAgent({messages, ...})`.

## Chat rendering and composer

### Message rendering

| Area | Rule in `src/ui/chat.tsx` |
|---|---|
| Completed text | Render `state.messages` as Markdown with `renderMarkdownCached()`. Memoize exact strings and reset the map at 500 entries. |
| In-flight text | Render `state.streamingMessage` as plain text. Render from state; do not append deltas, parse Markdown per delta, or clear text on `message_end`. |
| Thinking | Render plain text in collapsible `<details>`, open while streaming. |
| Tool rows | Key by `toolCall.id`, not index. Match results by `toolCallId`. Replace, rather than append, UI-only partials capped at 4096 characters. Rows without a result after abort or error inherit the parent message's `stopReason` instead of showing “queued.” |
| Message identity | The `msgIds` WeakMap keeps keys stable across retry and edit so `<details>` state survives. |
| Auto-scroll | The `stick` ref tracks whether to follow the bottom. Wheel or touch input unsticks it. Programmatic `scrollTop` also fires `onScroll`; do not let that event re-stick during a stream. Re-stick within 10px of the bottom. |

`FileAttachmentDetails` in `src/ui/chat.tsx` renders each complete `--- file: … ---` fenced block as closed `<details>` with a filename and line count. The expanded body shows the exact contents in a bounded scroller. Ordinary prompt text stays visible. In `src/ui/file-attachments.ts`, `inlineTextAttachments()` preserves the contents in both the payload and the inline editor. It uses a fence longer than any inner backtick run. `splitFileAttachments()` changes only the view and leaves malformed or marker-like prose untouched. Test: `npm run test:attachments`.

### Display by user turn

- Settings → Composer → **Turns visible** defaults to 3 (`pi.turnWindow`). In `src/ui/chat.tsx`, `turnsVisiblePref()` reads it and `setTurnsVisible()` emits `pi-turn-window-changed`. `ChatView` reapplies the gate from the latest turn.
- `gateSeqOfLastTurns()` in `lib/display-gate.mjs` hides messages before the Nth newest user turn in a gated view. It stores an absolute sequence number, so prepending older messages does not shift the gate.
- `resolveGateSeq(gate, filledFrom, msgs, turns)` re-anchors only if a non-null gate falls outside the loaded window. **A null gate stays null.** Small sessions without a `sparse` envelope and full state frames render in full.
- The ⤒ button appears only when content is hidden. Each click reveals one older user turn using `prevUserSeq`, from memory when possible or through `/range` otherwise. `displayFrom` marks the visible start; `filledFrom` marks the loaded start. Test: `npm run test:gate`.

### Send and retry

- In `src/ui/chat.tsx`, Enter sends and Shift+Enter inserts a newline. Check `isComposing` and key code `229` for IME input. Persist drafts under `pi.web.draft` and grow the input up to 200px.
- `send()` switches the labeled Send/Stop action and guards against double sends with the `sending` ref and a bounded wait of up to 1s for `isStreaming`. A failed send restores both draft and attachments.
- Attach up to six text files. Send images separately via the `images` argument; see [Image attachments](#image-attachments) for formats and limits. For an image-only turn, send a single space as text because Anthropic rejects empty text blocks.
- The usage bar in `src/ui/chat.tsx` prefers `usage.totalTokens` for last-call context percentage, otherwise it sums the four token fields. The “last-call” label accounts for differences in provider usage reporting. The bar also shows session input, output, and cost totals (↑↓$).
- Retry calls `agent.retry()`. `ProxyAgent` sends `{type:"retry"}`, receives `{type:"retried"}`, and streams the new run as ordinary agent events. The hub drops the failed assistant message and calls `agent.continue()` on the same transcript. It does not duplicate the user turn or rerun completed tools. A failed edit resubmission keeps its parked version. Under `?local=1`, the browser uses `agent.continue()` and repairs dangling `toolCall` parts so Anthropic/OpenAI-style requests do not contain tool calls without results.
- Settings → Retry stores `pi.autoRetry` (on by default). `pushAutoRetrySetting` sends `{type:"set-auto-retry"}` after every attach. The runtime preview shows progress, such as `retrying (2/5)…`. See [server.md](server.md) for hub retry eligibility, limits, and timing.

## Chat find

`src/ui/find.tsx` and `src/ui/chat.tsx` query `GET /api/agent/session/:id/search` across the whole session. See [server.md](server.md) for the search protocol.

- **Open:** Use Ctrl/Cmd+F or the header search button. If text is selected in a field, keep the browser's native find shortcut.
- **Results:** Show a role badge, turn, and one or two context lines per hit. Highlight matches with `<mark>` in the search UI, not in the chat Markdown or its memoization. Search user and assistant text only; omit thinking and tool output.
- **Status:** Show `N matches · live transcript|saved mirror · M messages · K searched`, plus `truncated` when applicable.
- **Identity:** Resolve each hit at jump time using its absolute sequence number. The `.pw-anchor` wrapper carries `data-seq`; a prefix fill can change array indices.
- **Jump:** For a hit in the visible live window, set `highlightSeq`, open its `<details>`, call `scrollIntoView()`, and disable auto-scroll. For a hidden or unloaded hit, open a read-only peek. Use the loaded slice if available. Otherwise, `ProxyAgent.peekRange()` in `src/proxy-agent.ts` fetches one range, validates its headers, and gunzips it. Unlike `fillWindow()`, it does not splice the result into `state.messages` or mount intervening history.
- **Peek:** Label the slice `seq a–b · read-only peek · not in the live window`. Step through hits with Enter or Shift+Enter. Close with Esc.
- **Staleness:** Compare the response's `rewriteSeq` to `state.sparse.rewriteSeq`. Edit, retry, restore, and compact can mark results dirty (“search again”); appends do not. Mark `source: jsonl` results dirty when the hub attaches. Switching sessions clears results and the query.
- **Debug:** `window.__piFind` exposes find state alongside debug globals such as `window.__piGate` and `window.__PI_PROVIDERS`.

Chat find and file contents search debounce with a `setTimeout` ref in the input handler, not a dependency-array effect. See [lessons.md](lessons.md) for the stale-closure behavior.

## File explorer

`src/ui/file-picker.tsx` provides two panes:

| Pane | Behavior |
|---|---|
| Listing | `/api/ws/files` returns directories first, then files ordered by descending modification time. Name mode filters the listing. |
| Preview | `/api/ws/file` is cached per path. `loadGen` and `selectGen` supersede stale responses. Preview stops at 120,000 characters. |
| Attach | Multi-select checkboxes queue a sequential batch. Text attachments are capped at 512KB. Images use the separate 8MB limit. |

- **Open an attached file:** The path button and ↗ **open file** action call `openFileViewer()` from `src/ui/chat.tsx`. The explorer opens in view mode with `initialFile`. It loads the parent directory, then calls `select(entry, dirOverride)` with the loaded directory rather than waiting for the `path` closure to update.
- **Remember location:** `pi.filePickerDir` stores the last directory. Fall back to the workspace root if it no longer exists.
- **Render previews:** `.md`, `.txt`, and `.log` use flow text. Code uses a highlighted, non-wrapping `<pre>` with a sticky line-number gutter.

### Name and contents search

- One search box switches between Name and Contents. Preserve the query for each mode. Switching to Contents reruns its query.
- Contents searches the current directory on the server. The left pane shows grouped results (`path (n)` and `line: text`), with `<mark>` on matches and a distinct active hit. The status line sticks to the top of the scroller.
- `jumpTo()` opens the hit at its source line and keeps the full `selPath`. Preview and `attachSel()` therefore target the right file even for hits in another directory.
- The preview header shows `n / m matches in file`, ▲/▼ controls, and ✕. Enter and Shift+Enter step through hits while the search box is focused. Hits beyond the preview cap show a warning.

### Per-line preview

- `codeLinesHtml()` and `splitHljsLines()` in `src/ui/line-split.ts` produce line-addressable markup. Each source line has `data-line="N"` and uses `.pw-code-line` for code or `.pw-prose-line` for prose. A minimum height preserves blank rows.
- Preview markup is inserted with one `innerHTML` write per file. A jump rebuilds the markup with `.pw-code-line-hit` on the target, then finds it via `querySelector()` and calls `scrollIntoView()`.
- `splitHljsLines()` closes and reopens highlight spans across newlines, such as block comments and template literals. The markup stays well-formed and copy works across lines.

## Model selector

- `src/ui/model-selector.tsx` reads `window.__PI_PROVIDERS`, backed by `pi.modelsCache` in `src/pi-import.ts`. See [server.md](server.md) for the provider catalog.
- Every picker open fetches `/api/pi/config` asynchronously. `cfgTick` refreshes the memoized list so catalog edits appear without a reload. In `src/pi-import.ts`, `fetchAndApplyConfig()` applies only the latest request: a slow boot response cannot overwrite a newer picker response in memory or localStorage.
- Group labels show `· custom` for `models.json` origins, `· no key` for keyless providers, and `· +N from provider` for discovered IDs. Rows with `discovered: true` get a `new` chip. The `hidden (no key)` footer lists unavailable providers and their reasons.

The composer, Settings, and hub share `lib/thinking-levels.mjs`:

| `thinkingLevelMap` | Available options |
|---|---|
| Level mapped to `null` | Hide it. |
| Map present; level omitted | Keep `off` through `high` available. `xhigh` and `max` each require an explicit provider string. |
| No map | Offer the six choices from `off` through `xhigh`. |

Model switches and session restores clamp unsupported saved levels to the nearest supported one. The hub applies the same rule to direct changes.

## Data use settings

`src/ui/data-settings.ts` owns the Settings → Data use preferences. The UI displays resolved values, reads settings on render, and writes on change.

| Preference | Values or purpose |
|---|---|
| `pi.imageLevel` | `auto`, `high`, `medium`, `low`, `none` |
| `pi.thinkingLevel` | `auto`, `paragraph`, `turnEnd`, `none` |
| `pi.imageMaxEdge`, `pi.imageMinEdge`, `pi.imageMaxBytes`, `pi.imageQuality` | Advanced image overrides |
| `pi.textLevel`, `pi.toolLevel` | Advanced stream overrides |
| `pi.imageRetention` | Image storage choice: `server` (default) or `browser` |

- Clients with `agent.setDataReduction()` push changes to the hub. `ProxyAgent.setDataReduction()` resends the stored configuration on every attach because the hub settings are per connection. Hub `note` frames reach the composer chip via `agent.onNote` without settling a pending prompt or steer reply.
- `resolveDataReduction()`, `planImageTransform()`, and `planResizeTarget()` in `lib/data-reduction.mjs` resolve image policy. `resolveThinkingPolicy()` and `resolveStreamPolicy()` in `lib/thinking-flush.mjs` resolve stream policy. See `tests/data-reduction.test.mjs` and `tests/thinking-flush.test.mjs`; §I1 of the former covers composer wiring.
- See [server.md](server.md) for stream coalescing and media retention. The client sends the retention choice in `x-pi-media-retention` on uploads and pushes the same setting over the WebSocket so hub writes follow it.

## Image attachments

`addAttachment(name, src, { encode })` in `src/ui/chat.tsx` handles planning, encoding, uploading, and adding each image chip. The input cap is 8MB per image. PNG, JPEG, GIF, and WebP are common inputs; passthrough formats such as SVG and HEIC are not rejected just because they are outside that set. Acceptance by the composer does not guarantee browser preview or provider support.

| Entry point | Client behavior |
|---|---|
| `addPicked(f)` | The file or folder picker fetches `{kind:"image", base64, mimeType}` with a token. Convert base64 to a `Blob` for encoding. |
| Clipboard `onAddImage(name, file, mimeType)` | Pass the pasted `Blob` directly. The paste handler does not materialize it as base64. |
| Steer or Stop recall via `onAddImage(..., im.data, im.mimeType, im.hash)` | Hydrate recalled images for the composer. Carry the hash and use `encode: false`. |
| `onRestoreAttachments(files, imgs)` for edit or regenerate | Hydrate transcript images without re-encoding. Reuse the exact bytes the model saw; reuse an existing hash instead of re-uploading those bytes during recall. |

- Apply `MAX_IMAGE_ATTACH` (four images) after planning. Passthrough counts as one image; a dropped image consumes no slot.
- Encode on add, not on send. The chip's `im.preview` is a `data:` URL of the selected bytes, not a second copy of the original when the image was transformed. That preview copy is released when the attachment is removed or sent.
- `addAttachment()` tracks async work with `pendingAttach`. `send()` waits up to 15s, then reads the live list with `getImages()`.
- `imageBytes` enforces a 12MB pre-send guard for inline WebSocket payloads only. Count `im.bytes`, with `data.length * 0.75` as a fallback. Exclude hash-only parts. Over the limit, report it with `note(...)`.
- `agent.prompt(text, imgs)` sends `{type:"image", mimeType, hash, bytes}` for uploaded images. This keeps base64 out of the turn and its saved transcript. If upload fails, keep the base64 and send an inline `data` part so the attachment is not lost. Hash-backed previews can also use the media URL directly as an `<img>` source.

### Encode and upload

`encodeForModel(file, policy = resolvedImagePolicy())` in `src/image-encode.ts` returns `{blob, mimeType, bytes, width, height, resized, note}`.

1. **Decide before decoding.** Read dimensions with `lib/image-dims.mjs`, a PNG/JPEG/GIF/WebP/BMP header parser. Keep the original for `mode: "original"` (`imageLevel: "none"`), `PASSTHROUGH_MIME` formats such as SVG, GIF, and HEIC, or files that meet both byte and resolution budgets. A small but very wide image still hits the resolution cap. If the header is unreadable, fall back to the byte budget. Surface passthrough reasons in the composer note.
2. **Decode once, at a capped size.** Call `createImageBitmap()` with `imageOrientation: "from-image"` and `resizeWidth: min(cap, width)`. One resize axis preserves aspect ratio and avoids materializing the full image. Clamping to source width avoids upscaling. Use oriented bitmap dimensions and `orientation: 1` when planning from the bitmap. When planning from raw metadata instead, pass the original dimensions and EXIF orientation; the planner swaps axes for orientations 5–8.
3. **Plan, then draw.** Pass MIME type, byte size, and dimensions to `planImageTransform()`. `planResizeTarget()` applies the byte and resolution caps, dimension floor, and quality ladder. Draw to the target using one scale factor for both axes.
4. **Prefer WebP.** Try `convertToBlob()` or `toBlob("image/webp")`. If the browser returns a different type, retry as JPEG. WebP preserves alpha; the JPEG fallback flattens it onto white.
5. **Keep the better result.** Replace the source if the encode is smaller, or if the source exceeded the resolution cap and the resized result fits the byte budget. Otherwise keep the original. On failure, keep the original and pass the reason, such as “couldn't decode…”, to the attach note.
6. **Upload binary.** `uploadImage(blob, mimeType, sessionId)` posts the selected blob to `/api/agent/session/:id/media`. `mediaUploadHeaders()` supplies `Content-Type` and `x-pi-media-retention`; non-loopback peers also receive the token. The client uses `{hash, mimeType, bytes}` on success and falls back to inline data on `null`. The media transfer uses the selected binary bytes, without a gzip or Brotli layer.

## Subagents

`src/ui/peer-store.ts` is the source of UI peer state. The server sends a `peers` snapshot and subsequent `peer` deltas.

| Component | Behavior |
|---|---|
| `PeerStrip` in `src/ui/peers.tsx` | Shows a chip per peer: role, status, elapsed time, and current tool. Running peers get Stop; multiple running peers also get Stop all. At the concurrency limit, show `at capacity`. A single 1s client interval updates elapsed time without asking the server for another frame. |
| `PeerPanel` in `src/ui/peers.tsx` | A chip opens the child's session through a second `ProxyAgent` (`pa.connect()`), leaving the main agent attached to the route's session. Render the child's transcript with shared Markdown and compact role and tool rows via `peerEntries()`. Offer Stop, Retry, Steer while running, and `open` to view `/s/<childId>` in a new tab with the normal chat UI. |

- `agent.controlPeer(...)` sends the WebSocket `peer` verb, which invokes the corresponding session operation on the hub.
- A `subagent` tool result with `peerId` in its frozen `details` gets a ↗ **peer transcript** button. It uses the same pattern as the bash row's terminal-dock action; see [terminal.md](terminal.md).
- `applyPeer()` ignores late progress that would resurrect a terminal status. Only server frames update the list. Session switches clear it, and the adapter resets its peer view on attach.

## Tail-first loading and IndexedDB

The server chooses what to transfer; the client chooses what to show. See [server.md](server.md) for the attach envelope, `/range` protocol, compression, and chunk alignment.

- The client advertises `tailFirst` and its cached reach (`haveTo`). A covered tail can come from IndexedDB; misses fall back to `/range`. The cache stores gzip NDJSON chunks as received and decodes them with `DecompressionStream` on read. Shared chunk boundaries come from `lib/chunk-window.mjs`.
- Use `rewriteSeq` and `rewrittenFrom` to detect invalidation after edit, restore, retry tail-drop, or compact. Validate the generation on every read. Chunks entirely below the rewrite boundary can survive.
- Transfer policy reads `navigator.connection` (`saveData`, `effectiveType`, `type`) and falls back to `/api/health.netClass`. Fast connections warm the whole session into IndexedDB in the background. Metered connections fetch older history on demand.
- Window loading does not set display granularity. See [Display by user turn](#display-by-user-turn).

| Cache property | Client behavior |
|---|---|
| Schema | `pi-session-cache`, version 2. Store gzip blobs under `[sessionId, rewriteSeq, fromSeq]` and a coverage record per generation. Compute misses by interval difference. |
| Eviction | 200MB LRU, with superseded generations evicted first. Rewrites start a new key space rather than erasing the old one. `sweepStale()` runs on attach and tab focus, with a 5-minute grace period and a 30-day hard TTL. |
| Write-through | Cache the attached tail and subsequent turns as they arrive. Rewrite the trailing partial chunk in place on `agent_end`, idle, or tab hide. Serialize writes per session. |
| Failure handling | Open lazily. Treat a 2s operation timeout as a miss and trip the circuit breaker after three failures. Server fetch remains available. |
| UI | Show each session's footprint in the session list. The Alive sessions dialog can clear cached data during a live run. A generation guard drops in-flight writes after a clear. |

See [pr-idb.md](pr-idb.md) for cache analysis.

## Storage and API key settings

| Store | Contract |
|---|---|
| `LocalStorageBackend` in `src/local-storage-backend.js` | Synchronous fallback when IndexedDB history stalls. Keys use `<dbName>:<store>:<key>` and a JSON `__keys` index per store. Hydrate each store's in-memory `Map` on first access. On quota failure, evict the largest other session and retry once. If it still fails, keep the change in memory; the server mirror remains durable. |
| `ProviderKeysStore` in `src/storage.ts` | `pi.key.<provider>` is the primary fast tier for local provider keys. `get()` and `has()` read it first; writes and deletes mirror it, and `list()` unions both sources. The pre-send check does not have to wait on IndexedDB. |
| `SessionsStore` in `src/storage.ts` | Keep bodies in `sessions` and metadata in `sessions-metadata`. Save and delete through the transaction shim. `updateTitle()` bumps `lastModified` in both stores for sorting and sync. |

`LocalStorageBackend.getAllFromIndex()` scans and sorts by field rather than using a real index. `transaction()` is a sequential shim. `getDB()` throws; callers cannot use raw IndexedDB through this backend.

In Settings → API keys, `add` and `replace` call the token-required `POST /api/pi/key-set`; `remove` calls `POST /api/pi/key-remove`. After either action, `fetchAndApplyConfig()` refreshes the picker without a reload. A configured provider can become selectable; an unavailable provider moves to the `hidden (no key)` footer. The client collapses duplicate display names. See [server.md](server.md) for credential persistence and catalog refresh.

## Session sync and runtime status

`src/session-sync.ts` synchronizes session mirrors and keeps a separate live runtime view.

| Operation | Client behavior |
|---|---|
| Push | Allow one in-flight put per ID. Set `pushDirty` if another push arrives during flight, then push again after completion. While disconnected, collect IDs in `pendingPushes`. Flush on open with 0–400ms jitter after mass reconnect. |
| Pull | `getSession(id)` waits up to 6s. Replies resolve explicit waiters and do not automatically write to storage. |
| Metadata merge | Throttle `sessions` broadcasts to 5s and use the `merging` guard to avoid overlapping passes. Compare `lastModified` per ID and write through the backend. The `sync-tombstones` setting suppresses deleted IDs for 30 days. |
| Runtime deltas | Apply `{type:"runtime"}` immediately, outside the metadata throttle. Drop stale sequence numbers and remove entries on idle. |
| Runtime snapshots | Replace `runtimeMap` with the runtimes embedded in each `sessions` frame. `seedRuntime()` ingests the boot snapshot from `/api/sessions`. |

- `runtimeMap` is volatile and keyed by session ID. Entries carry `status`, `startedAt`, `turn`, `currentTool`, `lastText`, `pendingPrompts`, `clients`, and `seq`.
- `onRuntime(cb)` fires immediately. `syncHealthy()` reports whether the sync socket is open; runtime state is live only while it is open.
- The session list pins live rows and shows badges and previews. `src/main.tsx` uses runtime state for the header activity button, resume banner, and `document.title`. See [server.md](server.md) for hub runtime frames and sequence numbers.

### Alive sessions dialog

- `src/ui/alive-sessions.tsx` reads `runtimeMap`. The header badge excludes the current session and turns red on error. The dialog includes the current session; the full session list still shows non-live sessions.
- Sort by error, running, then done, with newer `startedAt` first within each group. Resolve titles from `metadata.title`, the tail of `runtime.lastText`, then `Session <id8>`. A row opens via `loadSessionById`; the current row just closes the dialog. The footer reports live or paused via `syncHealthy()`.
- Kill is available only for active runs. Confirm inline, then send `POST /api/agent/abort`. After a successful request, show `stopping…` until runtime state changes. Abort failures do not surface a separate error; the run may already have ended. Error rows remain navigable but have no Kill action.

## Connectivity (`?local=1` only)

These rules apply to the in-browser agent, not the default `ProxyAgent`.

`init()` in `src/main.tsx` seeds `pi.proxyEnabled` (default `"1"` over HTTP) and `pi.proxyUrl` (default `location.origin + "/api/proxy"`). In `src/ui/proxy-stream.ts`, `shouldUseProxyForProvider()` selects a route when proxying is enabled:

| Providers | Route |
|---|---|
| `zai`, `openai-codex`, `nvidia`, unknown providers | Proxy |
| `anthropic` | Proxy only for `sk-ant-oat*` or JSON configuration keys |
| `openai`, `google`, `groq`, `openrouter`, `cerebras`, `xai`, `ollama`, `lmstudio` | Direct |

- `applyProxyIfNeeded()` clones the model and sets `baseUrl` to `proxyUrl + "/?url=" + encodeURIComponent(model.baseUrl)`. It does not mutate the catalog model. `createProxyStreamFn()` reads the proxy URL through the localStorage-first getter and calls `streamSimple(target, ...)`.
- `createApiKeyResolver()` checks `pi.key.<provider>`, then the backend store, then `POST /api/pi/key`. Race the request against 5s, then give only the server promise a bounded second wait of 8s. Mirror resolved keys to `pi.key.*`.
- For local provider auth errors, wait for `agent_end` and `waitForIdle()`, then inspect only the last assistant message. `looksLikeAuthError()` matches `401`, `403`, or authorization and key-error text. A match prompts for a key and stores it through `providerKeys`. The pattern is `/\b40[13]\b|unauthorized|forbidden|invalid[ _-]?(api[ _-]? )?key|api key|authentication/i`.

Provider routing detail: plain Gemini chat uses Google's OpenAI-compatible endpoint. Tool turns use native `generateContent` to preserve `thoughtSignature` and avoid a `400` for missing `thought_signature`. See [server.md](server.md) for provider routing on the default server path.

## Server tools bridge

`fetchPiServerTools()` in `src/pi-tools.ts` fetches `GET /api/exec/tools` once at boot, with an 8s timeout and caching. Each tool's `execute()` posts `{tool, params, stream}` to `/api/exec/tool` and forwards the client abort signal.

| Response | Client behavior |
|---|---|
| Streaming NDJSON, such as bash | Buffer partial lines across chunks. Send `{type:"partial"}` to `onUpdate(partialResult)` and return `{type:"result"}` as the final result. End-of-stream without a result returns an `isError` result. |
| Non-stream JSON | Normalize to `{content:[{type:"text",text}]}`. |

See [server.md](server.md) for the exec bridge and [terminal.md](terminal.md) for its terminal consumer.

## Message conversion and browser fallbacks

- **`src/llm.ts`:** `defaultConvertToLlm()` is vendored because the upstream helper is module-private. Keep only `user`, `assistant`, and `toolResult`; tool results must survive so the model sees tool errors. `customConvertToLlm()` first converts `system-notification` to a user message wrapped in `<system>...</system>`.
- **`src/id.ts`:** `makeId()` prefers `crypto.randomUUID()`. Fall back to an RFC 4122 v4 UUID using `getRandomValues()` on plain-HTTP LAN origins, where `randomUUID()` is unavailable. `copyText()` prefers the async Clipboard API and falls back to a hidden textarea with `execCommand("copy")`.

## Markdown and XSS protection

`src/ui/markdown.ts` uses marked with GFM and line breaks enabled.

- The custom `code` renderer takes only the first fence info token and validates it against `/^[a-zA-Z0-9_+#.-]+$/`. Run highlight.js only for a registered language and input up to 20KB to bound ReDoS risk. Otherwise use `escapeHtml()`.
- DOMPurify forbids `style`, `id`, and `name` to block inline styles and DOM clobbering. The `afterSanitizeAttributes` hook sets `target="_blank"` and `rel="noopener noreferrer nofollow"` on links.
- Rendering returns escaped source on failure instead of throwing.

## Diagnostics

- **`src/diag.ts`:** Keep a 2000-entry ring buffer with weighted log levels and trace IDs. Set the level through `?log=` or the panel and persist it under `pi.logLevel`. Always mirror warnings and errors to the console. Parse `buildId` from the script tag.
- **`src/ui/diag-panel.tsx`:** Open the diagnostics drawer from its floating button and filter warnings or errors. **Copy Diagnostics** includes client data and the server snapshot from `/api/debug/state`.
