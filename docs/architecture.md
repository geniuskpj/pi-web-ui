# pi-web-ui — Architecture

> Updated 2026-12-21 · Index and reading order: [docs/README.md](README.md)

This is the architecture overview. See [server.md](server.md) for server internals, [terminal.md](terminal.md) for the terminal, and [client.md](client.md) for the browser UI.

## Overview

- **Stack:** Preact in the browser, Hono on Node, and esbuild for bundling. No Vite.
- **Agent libraries:** `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`.
- **Default chat:** The agent runs on the server. Attached devices see the same live events. Closing a browser does not stop the run.
- **Legacy chat:** Add `?local=1` to run the agent in the browser.
- **Deployment:** Runs on Windows with MSYS Git Bash. Supports phones over plain HTTP on a LAN. `src/id.ts` provides fallbacks for browser APIs that require a secure context.

```text
Browser: Preact UI, localStorage, wterm       Node: Hono, port 8787 by default

PC / phone  <--- HTTP -------------------->  Static UI, REST, workspace, LLM proxy
            <--- WS /ws/agent ------------>  AgentHub ---> LLM providers
                                                |     ---> in-process tools
                                                +-----> worker ---> sessions/*.jsonl
            <--- WS /ws/sync ------------->  Session metadata and activity
            <--- WS /ws/terminal --------->  Terminal hub ---> PTY or pipes

                                             Provider keys and config: .pi/
```

## Module map

### Server, storage, and providers

| File | Responsibility |
|---|---|
| `server.mjs` | Hono middleware, REST, static files, WebSocket upgrades, LLM proxy, workspace endpoints, extension loading, and the exec bridge. Built-in tools: `read`, `write`, `edit`, `bash`, `read_img`. |
| `stop.mjs`, `lib/server-info.mjs` | Shutdown without Ctrl+C. Use the authenticated loopback endpoint and an atomic `<data>/server-<port>.json` PID record. Fall back to verified `taskkill /T /F`. |
| `agent-hub.mjs` | One server-side Agent per session. Resolves the system prompt and `settings.json` default model. Handles in-process tools, debounced persistence, attach replay, per-session subscribers, and retry. |
| `terminal-hub.mjs` | Terminal lifecycle, JSON WebSocket frames, and replay ring. Uses MSYS2 `script.exe` for the PTY tier or `bash -i` for the pipes tier. |
| `session-worker.mjs` | Worker-thread JSONL store. Writes to a temporary file and renames it atomically. |
| `session-id.mjs` | Shares `SESSION_ID_RE` across the worker boundary: `^[A-Za-z0-9_-]{1,80}$`. |
| `lib/system-prompt.mjs` | Resolves `WEB_SYSTEM.md` before `SYSTEM.md`. Composes the built-in prompt if neither exists. |
| `lib/pi-catalog.mjs` | Merges the built-in catalog, `models-store.json`, `.pi/models.json`, and `auth.json`. Supports `$ENV` keys and a keyless placeholder. Shows only usable entries in the picker. Normalizes `google` to its OpenAI-compatible endpoint. |
| `lib/provider-models.mjs` | Discovers provider models at boot and on a timer. Merges new IDs into the last-known-good set. |
| `lib/google-generative.mjs` | Uses native Gemini `generateContent` for tool turns. Preserves `thoughtSignature` across calls, which the OpenAI-compatible path cannot do. |
| `lib/retry-policy.mjs` | Classifies rate-limit, network, and transient server errors. Handles `Retry-After`, jitter, and `max_wait_ms` admission caps. |
| `lib/session-search.mjs` | Searches whole sessions. Returns roles, turns, snippets, and match offsets within result caps. |
| `lib/rg-json.mjs` | Builds `rg --json` arguments and parses grouped workspace results with per-file caps. |
| `lib/display-gate.mjs` | Uses sequence numbers to decide which user turns to show in large sessions. |
| `lib/thinking-levels.mjs` | Maps `thinkingLevelMap` to composer and Settings options. Clamps effort on restore or model switch. |
| `lib/turn-timing.mjs` | With `PI_WEB_TIMING=1`, records fetch headers, the first chunk, and hub stages. |

### Peers and media

| File | Responsibility |
|---|---|
| `lib/peer-roles.mjs` | Reads `.pi/agents/<role>.md` and its frontmatter. Applies the read-only tool baseline through `toolsForRole`. |
| `lib/peer-lifecycle.mjs` | Keeps the peer journal, budgets, and fixed tool-result schema. `peerStatusOf()` recovers status after a restart. |
| `peer-supervisor.mjs` | Owns child promises, the abort tree, caps, and heartbeats. Holds no hub lock during a child run. Warns 60 seconds before the deadline and allows 60 seconds for a response. `extend(+10m)` moves the deadline without pausing the child. |
| `peer-tools.mjs` | Reads role files and wires per-session tools, including the bound `subagent` tool. |
| `lib/image-dims.mjs` | Reads PNG, JPEG, GIF, WebP, and BMP dimensions from headers. Lets the composer apply a resolution cap before decoding. |
| `lib/image-read.mjs` | Supports `read_img`. Downscales with pi’s `@silvia-odwyer/photon-node` WASM decoder and falls back to pure JavaScript for PNG. |
| `lib/media-egress.mjs` | Stores media by content hash. Redacts media hashes on attach snapshots, `/range`, and `/session/:id` responses. |
| `src/image-encode.ts` | `encodeForModel()` decides whether to encode, decodes within the cap, plans the output, and produces WebP or JPEG. `uploadImage()` sends binary data. |

### Browser and build

| File | Responsibility |
|---|---|
| `src/main.tsx` | Initializes storage and token-aware HTTP/WebSocket clients. Resolves prompts and tools, creates the Agent or adapter, handles session load/save/delete, and renders the app shell. |
| `src/ui/chat.tsx` | Renders plain text while streaming and Markdown after completion. Owns the composer, editor, attachments, usage bar, and tool rows keyed by `toolCallId`. Keeps partial tool output in UI-only state. |
| `src/ui/file-attachments.ts` | Serializes and parses text-file attachments. Sent files are collapsed in `<details>`. The path button opens the workspace viewer. |
| `src/ui/file-picker.tsx` | Two-pane workspace explorer with cached previews and batch attachment. |
| `src/ui/terminal.tsx` | Manages wterm, JSON frames, OSC 133/7 scanning, mobile input, click-to-move, and the key strip. |
| `src/storage.ts` | Stores settings, keys, and sessions. `ProviderKeysStore` mirrors `pi.key.<provider>` into localStorage for fast lookup. |
| `src/local-storage-backend.js` | Synchronous IndexedDB replacement backed by localStorage. Uses an in-memory map and a per-store key index. |
| `src/session-sync.ts` | Handles `/ws/sync` metadata merges, push coalescing, pending pushes, and tombstones. |
| `src/proxy-agent.ts` | Adapts the server Agent to an Agent-like browser interface. Replays WebSocket events after reconnect. |
| `src/ui/proxy-stream.ts` | Implements the legacy `streamFn`. Clones requests before rewriting them for CORS proxying and handles races in `getApiKey`. |
| `src/pi-tools.ts` | Exposes server tools to the browser Agent. Calls `/api/exec/tool`; bash streams NDJSON. |
| `src/pi-import.ts` | Caches pi config in `pi.modelsCache` and `window.__PI_PROVIDERS`. Picks the default model. |
| `src/llm.ts` | Vendors `defaultConvertToLlm` for role filtering. Converts system notifications to `<system>` user messages. |
| `src/id.ts` | `makeId()` falls back from `randomUUID` to `getRandomValues` for UUID v4. `copyText()` falls back from the Clipboard API to `execCommand`. |
| `src/diag.ts`, `diag-panel.tsx` | Client log levels, a 2,000-entry ring, and a diagnostics drawer opened by a floating button. |
| `src/ui/markdown.ts` | Uses marked with GFM, highlight.js, and DOMPurify. Forbids `style`, `id`, and `name` attributes. Limits fence languages and applies a 20k cap against ReDoS. |
| `src/ui/settings.tsx`, `session-list.tsx`, `model-selector.tsx`, `system-prompt-dialog.tsx` | Dialogs and controls that use the same localStorage keys as the runtime. |
| `src/patches/*` | esbuild aliases for the attachment-utils patch and stubs for dropped docx, xlsx, jszip, Mistral, and model-discovery dependencies. |
| `build.mjs` | Builds `app-[hash].js` and `manifest.json`. Aliases highlight.js to `lib/common`, precompresses `.br` and `.gz` assets, and prunes stale bundles. |
| `vendor-wterm.mjs` | Downloads prebuilt `@wterm/dom` and `@wterm/core` npm tarballs. Bundles them into one ESM file under `public/vendor/wterm/`. |

## Boot sequence

### Server (`node server.mjs`)

1. Resolve `PI_DIR`, `DATA_DIR`, `PORT`, and `HOST`. Generate or load the persisted token if none is configured.
2. Install request logging and the `/api/*` auth middleware. Register the static catch-all last.
3. Start `loadPiExtensions()` asynchronously. Create the session worker, AgentHub, and terminal hub.
4. Provision the terminal bridge in the background. Start `serve()` with a WebSocket upgrade handler that checks access before routing by pathname.

### Browser (`src/main.tsx`, `init()`)

1. Clear storage if `?reset-storage` is present. Apply the theme.
2. Wrap `fetch` to attach `x-pi-web-token` and prompt and retry on `401`. Wrap `WebSocket` to append `?token=`.
3. Resolve `piSystemPrompt` through `/api/pi/system`. Prefetch `/api/exec/tools`.
4. Seed proxy settings in localStorage. Call `createAgent()` with the stream and key resolvers wired. Render the app and connect `sessionSync`.
5. Refresh config and restore `?session=` in the background.

## Core flows

### Chat and retry

- The editor calls `ProxyAgent.prompt()`. The adapter sends `{prompt, content, images}` to `/ws/agent`.
- The Agent runs in Node. Built-ins and pi extension tools run in-process, using the same tool objects as the exec bridge.
- Provider keys come from `.pi/auth.json`, then the provider’s `apiKey` in `.pi/models.json`. A custom provider without a key gets the keyless placeholder. See the provider catalog in [server.md](server.md).
- The hub broadcasts `message_update`, tool partials, `agent_end`, and other events to every attached device. Attach subscribes first and buffers events per session while assembling the snapshot. `onEvents()` fans out through per-session subscriber sets, including SSE subscribers.
- `retry()` removes the error message and calls `agent.continue()`. It resumes at the failure point. It does not duplicate the user turn or rerun finished tools.
- Auto-retry covers rate limits, network failures, and transient 5xx responses. The default allows five retries with base waits of 3, 6, 9, 10, and 30 seconds.
- With `?local=1`, the browser runs the Agent. Its `streamFn` uses `/api/proxy` when the provider lacks CORS support.

### Persistence and restore

| Step | Behavior |
|---|---|
| Server save | The hub persists authoritative JSONL after each turn, even with no browser connected. |
| Browser mirror | `saveSession()` debounces writes for 1,200 ms. It saves to `SessionsStore` and calls `sessionSync.push(id)`. |
| Metadata sync | The client sends a `put` over `/ws/sync`. `broadcastSessions()` fans metadata out to other devices. |
| Flush | `agent_end`, `pagehide`, and `visibilitychange` flush pending browser saves. |
| Restore | A `?session=` URL or session-list click calls `loadSession()`. It reads both local storage and `/api/agent/session/:id`, chooses the copy with more messages, repairs the server mirror as needed, and initializes a new Agent with those messages. |

### Session activity

- The hub keeps `status` (`running`, `idle`, or `error`), `startedAt`, `turn`, `currentTool`, `lastText` (up to 120 characters), and `pendingPrompts` in memory.
- Agent and tool start/end events and assistant `message_end` send immediate `{type:"runtime", runtime:{…}}` frames over `/ws/sync`. They bypass the 300 ms coalescing window, the 1 s list cache, and the client’s 5 s metadata merge.
- `message_update` refreshes the preview in memory. Streaming preview broadcasts are limited to once every 2 seconds per running session.
- Every runtime frame carries `clients` and advances the shared `seq`. This includes attach/detach counts emitted through `agentHub.emitRuntime()` and changes to queued prompts.
- `/api/sessions` and full `sessions` frames include non-idle runtime. Detached clients see activity metadata, not agent event deltas. An attached client gets a snapshot followed by live events.
- The client checks `seq` before updating `runtimeMap`. Runtime state is never persisted or merged by `lastModified`.
- The session list pins running and failed sessions with badges and previews. Activity also appears in the header button, the resume banner on a bare boot, and the page-title prefix.
- `AliveSessionsDialog` (`src/ui/alive-sessions.tsx`) provides live rows and click-to-navigate. Kill requires confirmation and calls `POST /api/agent/abort`. Finished rows briefly show `✓ done`. The footer shows live or paused status.

### Bash through the exec bridge

- Bash streams NDJSON: `partial` frames followed by a final `result`. The server throttles partials to 250 ms; the browser keeps them out of persisted messages.
- Stopping a run aborts the fetch. The server handles connection `close` with an `AbortController` and terminates the process tree with `taskkill /F /T`.

### Terminal

- Opening the dock calls `loadWterm()`. It loads the vendored bundle first, with CDN fallbacks.
- The client connects to `/ws/terminal?session=&cols=&rows=`. The hub replays buffered output, then sends live `{t:"d"}` frames to `wterm.write()`.
- The client sends stdin in `{t:"i"}` frames. The mobile entry bar sends value differences; the key strip sends raw bytes.

## Trust boundaries and authentication

### Token and HTTP access

- `AUTH_TOKEN` comes from `PI_WEB_TOKEN` or a generated 24-byte base64url value persisted to `data/auth-token.txt`. `tokenMatches()` compares tokens with `crypto.timingSafeEqual`.
- The default `/api/*` rule requires a token from non-loopback peers, except for `/api/health`. A loopback peer gets the exemption only when it uses a local `Host` (`isLocalHost()`). A local reverse proxy serving a public host must present the token in every gate mode.
- HTTP uses the `x-pi-web-token` header. The `?token=` query form is accepted only on `/ws/*` upgrades. Cross-origin browser requests cannot send the custom header without CORS approval; sensitive routes do not rely on loopback alone.

| Access rule | Routes |
|---|---|
| Always require a token | `POST /api/exec/tool`; `GET /api/pi/keys` (all provider keys); `GET /api/ws/file` (content); `POST /api/pi/key-set`; `POST /api/pi/key-remove` |
| Token, loopback peer, and local `Host` required | `POST /api/server/shutdown`. Also checks any supplied `Origin` in every mode. |
| Default API rule | `GET /api/exec/tools` (metadata only); `GET /api/ws/files` (listings); `POST /api/pi/key` (one provider); `/api/sessions`; `/api/debug/state` (audit tail) |

- Key mutations write `.pi/auth.json`. They neither log nor echo the key.
- `npm run test:security` checks the access rules, including requests from a non-loopback peer.

### Host and Origin checks

- Loopback is an OS boundary, not a browser boundary. The origin gate helps prevent DNS rebinding from inheriting loopback trust.
- Where the gate applies, `Host` and any supplied `Origin` must match entries in `ALLOWED_HOSTS` exactly. Matching uses bracketed IPv6, strips trailing dots, and does not use suffixes. Malformed origins fail closed.
- An origin without a port uses the scheme default: HTTP 80 or HTTPS 443. A portless `Host` is checked against the app port and ports 80/443. A TLS reverse proxy can add its public `name:443` using `PI_WEB_TERM_ORIGIN`. Other local apps are not trusted merely because the hostname matches.
- The allowlist includes localhost, `127.0.0.1`, the machine hostname, interface IPs, and configured extras.

| `PI_WEB_ORIGIN_GATE` | General gate behavior |
|---|---|
| `auto` (default) | Checks loopback peers. Remote peers with a valid token may use custom hosts, subject to route-specific checks. |
| `strict` | Checks all peers. |
| `off` | Disables the general check and warns at boot. Route-specific checks still apply. |

### WebSocket upgrades

| Endpoint | Rules in addition to the shared token gate for non-loopback peers |
|---|---|
| `/ws/terminal` | The hub enforces a strict Origin allowlist. An absent `Origin` is accepted only on loopback. WebSockets do not use CORS. |
| `/ws/sync`, `/ws/agent` | The upgrade handler checks any supplied `Origin` against the same allowlist. Non-browser clients without `Origin` still follow the token rules. |

- Use unguessable session IDs of at least 16 characters. The ID is used for loopback reattachment. Because clients can choose IDs, the Origin check remains important.

### Workspace files and audit

- Tools and picker paths pass through `assertInsideRoots()`. It walks real paths and confines access to the workspace and agent directory.
- The picker hides dotfiles and denies direct access by default. Prompt-file exceptions include `.pi/WEB_SYSTEM.md` and `.pi/SYSTEM.md`; `.pi/auth.json` stays blocked.
- `WEB_SYSTEM.md` is a self-contained web prompt. The web UI does not read pi’s `.pi/APPEND_SYSTEM.md` as part of prompt resolution.
- The tool audit retains 50 entries. `/api/debug/state` exposes the latest 20 and uses the same Host-derived Origin check as the LLM proxy.

## Environment

All settings are optional. See `.env.example` for the full list.

Precedence, highest first:

1. Exported shell variables.
2. The file specified by `PI_WEB_ENV_FILE`.
3. `.env` beside `server.mjs` or the executable.
4. `.env` in the launch directory.
5. Built-in defaults.

| Variable | Default | Purpose |
|---|---|---|
| `PI_DIR` | `~/.pi` | pi configuration: `auth.json`, `models-store.json`, `models.json`, and `extensions/`. |
| `PI_WS` | Parent of `PI_DIR` | Workspace root, bash working directory, and filesystem boundary. |
| `PI_WEB_DATA_DIR` | `<repo>/data`; `~/.pi/web-data` for Bun standalone | Sessions, token, logs, media, terminal bridge, and staged extensions. Stays outside the embedded read-only filesystem. |
| `PI_WEB_RUNTIME_MODULES` | `<executable>/runtime/node_modules` | Standalone `pi-ai` compatibility module with esbuild-bundled `Type`. Linked into the extension staging area. |
| `PORT` / `PI_WEB_PORT` | `8787` | HTTP port. |
| `HOST` / `PI_WEB_HOST` | `0.0.0.0` | Listen address. |
| `PI_WEB_TOKEN` | Auto-generated | API and WebSocket token. If unset, the server generates it on first boot and persists it to `data/auth-token.txt`. |
| `PI_WEB_TOOLS` | All | Comma-separated exec tool allowlist. Omit `subagent` to disable the peer/arena path. |
| `PI_WEB_BASH` / `PI_WEB_BASH_SHELL` | On / `C:\Git\usr\bin\bash.exe` | Enables the bash tool and selects its shell. |
| `PI_WEB_DEBUG` | Off | Verbose server logging. |
| `PI_WEB_LOG_DIR` | `<PI_WEB_DATA_DIR>/logs` | Mirrors console output to daily `server-YYYYMMDD.log` files with ISO timestamps and levels. Falls back to console-only logging if the directory fails. |
| `PI_WEB_EXIT_ON_STDIN_CLOSE` | Off | Runs graceful shutdown when the parent closes stdin. Useful for piped launches and tests. |
| `PI_WEB_SHUTDOWN_TIMEOUT_MS` | `15000` | Watchdog from listener shutdown through shells, agents, store, worker, and PID cleanup. Clamped to 1,000–120,000 ms. |
| `PI_WEB_WS_DEFLATE` | On | Set to `off` to disable permessage-deflate on all three WebSocket endpoints. |
| `PI_WEB_MEDIA_TTL_DAYS` | `30` | Removes old media from `data/media`. `0` keeps everything. |
| `PI_WEB_MEDIA_CACHE_MB` | `64` | In-memory read cache for the media store. |
| `PI_WEB_DATA_REDUCTION_DEBUG` | Off | `1` logs one `[data-reduction]` line per block with modes, forwarded and dropped bytes, and flushes. |
| `PI_WEB_MODEL_DISCOVERY_MS` | `1800000` | Refreshes provider `/models` every 30 minutes by default after the boot scan. Skips overlapping scans. Error, empty, or shorter results do not remove known IDs. |
| `PI_WEB_LLM_CONCURRENCY` | `2` | Caps in-flight LLM calls across sessions and peers. `0` means unlimited. Limits retry pressure on shared admission queues, including NVIDIA `queue max_wait_ms` 503 responses. |
| `PI_WEB_READ_IMG` | On | `0` disables `read_img` downscaling and returns the original bytes. |
| `PI_WEB_READ_IMG_MAX_EDGE` | `1568` | Longest edge in pixels after `read_img` downscaling. |
| `PI_WEB_BLOCKED_PROVIDERS` | `github-copilot` | Excludes providers from the catalog, hub, picker, and hidden footer. The default avoids cached `gemini-*` ID collisions and a provider that requires billing. `none`, `off`, or an empty value disables blocking. |
| `PI_WEB_TERM_COLS` / `PI_WEB_TERM_LINES` | `110` / `32` | Terminal grid. Applied with `stty` for PTYs and with `COLUMNS`/`LINES` for pipes. |
| `PI_WEB_TERM_BRIDGE` | Auto | `conhost` forces Windows ConPTY; `0` or `pipes` forces pipes; a path selects an MSYS PTY bridge. Auto provisions SHA-256-pinned MSYS2 `script.exe` into `data/bin/script/` and checks that it runs. |
| `PI_WEB_TERM_ORIGIN` | Auto | Adds exact `host[:port]` entries to the shared Host/Origin allowlist. For a TLS reverse proxy, add the public `name:443`. |
| `PI_WEB_ORIGIN_GATE` | `auto` | Controls the general Host/Origin gate. `strict` checks all peers; `off` disables it. |
| `PI_GIT_HOME` | Unset | Overrides the Git root for the terminal environment and the bridge-provisioning tar fallback. |
| `PROXY_IDLE_MS` | `150000` | LLM proxy stall watchdog. |

## Implementation caveats to verify

| Area | Behavior to verify |
|---|---|
| Static serving | The static catch-all has an unused `body2()` path and repeats compressed-asset logic. This can duplicate `.br` and `.gz` reads. |
| Extra token checks | `/api/exec/tools` and `/api/pi/key` also compare against the environment-derived `PI_WEB_TOKEN` with `!==`. This extra check is active only when that variable is set. It does not use the generated token or the constant-time helper. |
| WebSocket backpressure | Above 4 MB buffered, the sync hub drops frames, which can lose mirror metadata updates. The terminal hub terminates the lagging socket instead; the client reconnects and replays. |
| Browser token wrappers | URL substring checks for `/api/` and `/ws/` are not origin checks. The wrappers can attach the token to unrelated URLs. The LLM proxy strips `x-pi-web-token` before forwarding. |
| LLM proxy address checks | `proxyTargetBlocked` and `dottedFromInet` check hostname and address patterns, including alternate IPv4 and mapped IPv6 forms. They do not resolve and pin DNS results, so hostname checks alone do not exclude private resolved destinations. Redirects are checked again, and cross-host redirects drop `Authorization`. |
| Editor double-send guard | `send()` polls `isStreaming` every 25 ms for up to 1 second. |
| Local storage quota | `LocalStorageBackend` can silently evict the largest other stored session. |


요약: 원본은 모듈, 데이터 흐름, 인증 규칙을 상세히 설명하지만 긴 문단과 과거 수정 기록이 섞여 있습니다.  
재작성본은 비어 있어 비교할 내용이 없습니다. 원본을 바탕으로 짧은 목록, 표, ASCII 구조도를 갖춘 개선본을 작성했습니다.

실행 명령: 문서 변경만 있어 실행할 명령은 없습니다.
