# Features & implementation notes
Updated 2026-12-22

> 원본은 운영 한계, 보안 경계, 실패 시 동작과 테스트 근거를 더 잘 설명합니다.  
> 정리본은 변경 이력을 걷어내 읽기 쉽지만, 실제 사용과 문제 해결에 필요한 조건까지 일부 생략합니다.

## Build, dependencies, and CI

| Item | Details |
| --- | --- |
| Size | Bundle: ~1.0 MB, or ~0.20 MB with Brotli. `node_modules`: ~75 MB. |
| Dependencies | `preact`, `pi-agent-core`, `pi-ai`, `marked`, `dompurify`, `highlight.js` (`lib/common`), and `diff`. Server only: `hono`, `ws`, and `undici`. |
| Node.js | `package.json` → `engines`: Node ≥ 24. Only Node 24 and 25 are tested and supported. |
| Theme | `public/assets/app.css` is the vendored, compiled Tailwind output from pi-web-ui. There is no runtime dependency on pi-web-ui. New component styles live in `public/style.css`. |

- Only OpenAI-compatible providers are supported. Provider SDKs are replaced with `stubs/empty`.
- `package.json` → `overrides` and `build.mjs` → esbuild `alias` both enforce the replacement. npm 9/10 can ignore `file:` overrides. The alias keeps real SDKs and their transitive imports, such as `@opentelemetry/api`, out of the bundle regardless of npm resolution.
- `.github/workflows/ci.yml` runs Node 24 and 25 on Ubuntu and Windows. It runs `npm ci`, type checking, the build, then the hermetic store, runtime, SSRF, retry, and security-gate suites.
- Real-LLM suites (`test:agent`, `test:steer`, `test:killstop`) and the Windows/PTY terminal smoke test are opt-in. Compaction, fork, and shutdown suites are local because they need a Bash/PTY host.

## Agent and session architecture

```text
Browser tabs ── /ws/agent ──> Server agent ──> Workspace tools and pi extensions
Browser tabs <── agent events ── Server agent ──> Session mirror on disk
Browser tabs <── /ws/sync runtime frames ──────── Session hub
```

- The server-side agent is the default chat path. The client uses `src/proxy-agent.ts` over `/ws/agent`.
- Tools and pi extensions run in the server process. Provider keys stay in `.pi/auth.json`.
- Agent events reach all attached devices. Runs continue when the browser closes.
- `?local=1` runs the agent loop in the browser instead.
- Sessions are stored in `localStorage` and mirrored to `data/sessions/*.jsonl`. They survive page reloads and server restarts. Live runtime status is separate and is not persisted.

| Artifact | Purpose | Retention |
| --- | --- | --- |
| `data/sessions/*.jsonl` | Active server-side session transcripts | Session lifetime |
| `data/sessions/<id>.versions.jsonl` | Saved transcript tails from edits and version switches | Removed when the session is deleted |
| `data/tmp/precompact/<id>-<ts>.jsonl.gz` | Compressed backup of the mirror before compaction | Pruned after 31 days |
| `data/tmp/fetch/<slug>.md` | Full Markdown output for oversized fetch results | Pruned after 7 days |
| `<data>/logs/server-YYYYMMDD.log` | Daily server log | Log directory configurable via `PI_WEB_LOG_DIR` |

## Workspace tools and browser automation

| Interface | Behavior |
| --- | --- |
| `GET /api/exec/tools` | Lists available tools. |
| `POST /api/exec/tool` | Executes a tool. Always requires the API token. |
| `GET /api/debug/state` | Exposes the execution audit, including the last 50 Bash invocations and their outcomes. |
| `GET /api/ws/files?path=` | Returns a structured listing for the picker. Hides dotfiles and rejects unapproved dotfile paths with `403`. |
| `GET /api/ws/file?path=` | Reads text with NUL-byte detection or returns images as Base64. Caps reads at 8 MB. |

- Built-ins are `read_file`, `write_file`, `edit`, `bash`, and `fetch`. There is no separate `ls` tool; use Bash to list files.
- A lightweight server-side shim loads the user's `.pi/extensions/*.ts`. `PI_WEB_TOOLS` optionally restricts which tools can run.
- Filesystem tools and workspace file endpoints use the same realpath-based containment checks. File endpoints take workspace-relative paths and require the token, including from loopback.
- `edit` accepts a path nested in `edits[]` as a fallback. If no path is present, the error shows the expected call shape.

## Pi extensions (custom tools)

- `server.mjs` stages `.pi/extensions/*.ts` into `<data>/ext-loader/` on every boot and extension reload: a `node_modules` shim exposes only `defineTool`/`createAgentTool` identities for `@earendil-works/pi-coding-agent`, real runtime packages (e.g. `@earendil-works/pi-ai`) are symlinked, and the loader calls the module's `default(pi)` with a Proxy that supports `registerTool`, `cwd`, and `agentDir`. Any other `pi.*` call is a loud no-op (`[ext] <file>: pi.<name>() not implemented in web loader`).
- Only `export default function (pi)` modules are accepted; tools register via `pi.registerTool({...})` and run in the server process with the same machine trust as the pi TUI (the API token is the trust boundary; `PI_WEB_TOOLS` narrows the list).
- **Failure mode:** an extension that fails to import (e.g. a TS syntax error) is dropped with a `[ext] <file> failed: …` warning in the server log and an entry in `extensionErrors` (exposed via `GET /api/debug/state`). This is SILENT to chat users — a broken extension just means its tools are absent. Review task: surface a boot banner + diag-panel entry (open item, 2026-12-22). A real incident: `hanchat.ts` shipped two syntax typos (an orphaned string in a `description` object and a missing comma), so its three tools never registered while the other extensions loaded.
- The system prompt's `<tools>` section is GENERATED from the allow list in the PREVIOUS format (user decision 2026-12-22, designed with gpt-6.2-astra): one `- name: description` bullet per allow-listed tool, plus the standing custom-tools line. The hub passes the ACTUAL per-session tool objects (`getTools` result — PI_WEB_TOOLS-filtered, peers without `subagent`) into `resolveSystemPrompt`, which appends the section after the prompt-file body (the built-in path renders the same section via its own `<tools>` wrapper). `.pi/WEB_SYSTEM.md`'s hand-maintained tool bullets were removed — the generated section replaces them and survives extension hot-reloads. Omitting `tools` entirely keeps the file verbatim (embedder back-compat). Tests: `node tests/system-prompt.test.mjs` (T1–T5 pin body preservation, name+description bullets, once-only placement, and allow-list propagation).

### Fetch

- `fetch` makes a server-side GET request. `lib/hp2.mjs` turns HTML into Markdown. It selects site-specific content for Wikipedia, GitHub, MDN, Hugging Face, and Docusaurus, strips boilerplate by token matching, and preserves code fences.
- The converter adds about 230 KB of dependencies. It does not use jsdom, DOMPurify, or an external HTML-to-Markdown executable.
- Fetch shares the LLM proxy's SSRF defenses: `proxyTargetBlocked`, `llmAgent` → `proxyLookup` with depth 2, and explicit revalidation at every redirect hop.
- The first 50 KB are returned inline. Larger Markdown results are saved in full so `rg` and `read_file` can retrieve sections.
- `raw: true` returns the unmodified response body. The body cap is 3 MB. The timeout defaults to 20 seconds and is capped at 60 seconds.
- Test: `npm run test:fetch`.

### Chromium DevTools Protocol

- `cdp_eval` evaluates JavaScript in the user's debug browser on port `9222` for UI automation and verification.
- `node cdp-open.mjs <url>` opens a URL. Use `--list` to list tabs or `--close <id>` to close one.
- `cdp-open.mjs` uses the browser-level WebSocket: `Target.createTarget` → `Page.navigate` → wait for `Page.loadEventFired`. This avoids popup blocking from `window.open` and Edge's `/json/new` behavior that can leave the tab at `about:blank`.
- The CDP tools support Chrome and Edge. Firefox and Safari are not supported.

## Using the Bash tool

- Ask in plain language, in any supported chat language. For example: “Build the project and show me the errors” or “Find every TODO in `src/` with `rg`.”
- No per-conversation configuration is required. The model writes the command, and the tool row shows it before and during execution.
- The row shows `running…`, live partial output, and a final `✓` or `✗ error`. The first byte appears immediately; subsequent updates are throttled to 250 ms. Expand the row for the arguments and output.
- The visible tail is capped at 2,000 lines and 50 KB. If truncated, the result includes the path to a temporary file with full output.
- **Stop** or switching sessions kills the whole process tree via `taskkill`. Timeouts and aborts return partial output with `isError: true`. Spawn failures also set `isError: true`.
- A nonzero exit returns output and `exit <code>` without setting `isError`.

| Setting | Behavior |
| --- | --- |
| Working directory | `PI_WS`, or the parent of `PI_DIR`. |
| Shell | Resolved once at startup. The documented Windows install uses `C:\Git\usr\bin\bash.exe`. Set `PI_WEB_BASH_SHELL` to a verified `usr\bin\bash.exe`, not `bin\bash.exe`, which may fail to load MSYS DLLs. A missing shell disables the tool and is logged at boot. |
| `PATH` | pi's `bin/` is prepended, making `fd` and `rg` available. |
| Timeout | Optional per call as `timeout` in seconds. Bash clamps it to 600 seconds; the exec bridge imposes an effective cap of 120 seconds via `AbortSignal.timeout(120000)`. |
| Registration | On by default. Set `PI_WEB_BASH=0` to disable it. |
| Authentication | Always requires the API token. The browser prompts if the token is missing. |

- For scripts, send `POST /api/exec/tool` with the `x-pi-web-token` header and JSON such as `{"tool":"bash","args":{"command":"pwd"}}`.
- Bash runs with the same machine trust as the pi TUI.

## Editing, versions, and retry

### Edit a message or restore a version

- Hover over a user message and select **✎ edit**. The textarea opens in the bubble, not the composer. Opening it makes no server call, refresh, or version.
- Later messages dim below a dashed divider labeled “messages below will be replaced.”
- **Enter** adds a newline. **Ctrl/Cmd+Enter** or **Resubmit** saves. **Esc** or **Cancel** discards the edit. Focus returns to the edit button on cancel and to the composer on save.
- `editCommit` does nothing if the text is unchanged. If it changed, the hub saves the old prompt and responses as a delta, truncates the active mirror to the unchanged prefix, then submits the edited prompt normally.

| Delta field | Meaning |
| --- | --- |
| `vid` | Monotonically increasing version ID |
| `turn` | Cut index |
| `firstId` | ID of the first message in the saved tail |
| `count` | Number of saved messages |
| `reason` | Why the delta was saved |
| `messages[]` | Full saved tail |

- The stats bar's **🕘 versions picker** lists metadata and a preview of the first text. **Switch to** restores a tail losslessly and first saves the current tail as a `switch-away` delta.
- The hub restores directly rather than going through client PUT guards. `broadcastState` resyncs attached devices.
- The design uses linear deltas instead of pi's append-only `id`/`parentId` tree. The inline experience follows llama.cpp-webui's sibling-branching UX.
- `forkSession` remains server-side for pi's `/clone` utility. There is no fork button.
- Tests: `npm run test:versions` and `npm run test:fork`.

### Retry a failed run

- The **Retry** button resumes a failed turn. `hub.retry(id)` drops trailing assistant error or abort artifacts and any orphaned tool results. It then calls `agent.continue()` against the same transcript.
- The user turn appears once. Completed tool calls do not rerun. If the fallback path resends the user turn from an assistant tail, it removes the original copy first.
- A healthy turn cannot be regenerated by Retry. The hub returns `{ok:false, reason:"nothing to retry…"}`.
- In-browser mode (`?local=1`) mirrors this behavior with `agent.continue()`.
- An edited turn is retried without losing the saved version. The old tail was parked before resubmission, so an error neither removes the picker entry nor creates a duplicate delta.

| WebSocket request | Response |
| --- | --- |
| `{type:"retry"}` | `{type:"retried"}`; the run streams as normal agent events. |
| `{type:"set-auto-retry", enabled, attempts, delayMs}` | `{type:"auto-retry", …}` |

### Automatic retry

| Setting | Behavior |
| --- | --- |
| Toggle | **Settings → Retry**. On by default; stored in `localStorage` as `pi.autoRetry` and sent on each attach. |
| Retryable | 429, rate limits, quota errors, overload, 5xx, and network failures. |
| Not retryable | 401/403, invalid keys, and context overflow. |
| Default schedule | Five attempts. Waits: 3s, 6s, 9s, 10s, 30s. Extra attempts on the default schedule use 30s. |
| Timing adjustments | 10–20% jitter, capped at 5s. `Retry-After` is honored up to 5 minutes. |
| Custom schedule | Attempt count and base delay are configurable. A custom base uses exponential backoff. |

- Only consecutive failures of the same turn share a budget. Success or user action resets the counter.
- An exhausted budget shows “auto-retry gave up after N attempt(s) — press Retry to try again.”
- `lib/retry-policy.mjs` is tested deterministically. `tests/retry.test.mjs` covers consecutive Kimi 503s.
- `npm run test:retry` uses pi-ai's faux provider. No network or keys are needed. It checks retry at the failure point, transcript and tool-call deduplication, automatic recovery and exhaustion, non-retryable errors, version survival, and refusal to retry a healthy turn.

## Chat attachments

- **Workspace text files** (the picker) and **device text files** (this device) share one chip type and one wire format: the prompt carries `--- file: <path> ---` plus a fenced block whose fence is longer than every inner backtick run. The agent, hub, and server never see a difference; a 19-case regression suite pins the serializer bytes.
- **Device files** (`src/ui/device-attachments.ts`) are read as UTF-8 text in the browser and attached through the existing chips. Gates: 256 KiB per file, 1 MiB total per composer, extension/`text/*` allowlist, fatal UTF-8 decode, control-character scan. The budget is reserved synchronously BEFORE the async read (per-path `{owner, bytes}` charges; released on read failure, chip removal, and clear-after-send) and in-flight reservations count against the 6-text-chip cap so a burst cannot slip past it. Surfaces: the 📎 dialog's [Workspace | This device] panel (workspace selections survive the switch), non-image clipboard file items, and file drag-drop anywhere in the chat column (depth-counted highlight; `preventDefault` on dragover AND drop — a missed default makes the browser navigate to the dropped file).
- **Clipboard code parsing** (`src/ui/clipboard-code.ts`, pure, no deps) recognizes code pastes and normalizes copy artifacts: editor line-number gutters (`123  code`, `123: code`, `123→code` — same delimiter class on every gutter line, strictly sequential numbers at column 0), terminal prompts (`$`, `PS C:\…>` on every nonblank line), zero-width-space prefixes, CRLF/lone-CR line endings. It abstains (native paste) on prose, mixed artifacts, already-fenced text, and over-budget input (256 KiB, 20k lines, 8,192 chars/line, all checked before heavy scanning). A recognized clean paste auto-ATTACHES as a `pasted-code.<ext>` chip — the visible preview icon in the composer and a collapsible attachment in the sent bubble (chip content rides the inline wire format, so the model sees identical bytes); if the chip budget/count rejects it, the paste falls back to a fenced insertion so content is never swallowed. Any content-changing cleanup (gutters, prompts, CRLF) is offered by a non-blocking strip above the composer — **Clean & insert / Attach as file / Paste as-is / ✕** — never a silent transform, never `window.confirm`.
- **Length stops:** a reasoning model can spend its whole output budget on thinking and end with `stopReason: "length"` and no answer (observed: `output: 4258, reasoning: 4257` on z-ai/glm-5.3-flash). The assistant row renders an amber "⚠ Output limit reached …" with a **Continue** button that sends “Continue — answer now.” as an idle prompt (never a steer; latched against double-clicks). The hub does not auto-continue.
- Paste/drop flows reuse the image funnel's in-flight counter, so `send()` waits for device reads exactly like image encodes. Tests: `node tests/file-attachments.test.mjs`, `node tests/device-attachments.test.mjs`, `node tests/clipboard-code.test.mjs` (node ≥ 24 strips the pure TS modules' types).

## Compaction

- Select **⤓ compact** in the stats bar. It is available in server-side mode when idle and the transcript has more than six messages. Compaction is manual, like pi's `/compact`.
- Following pi's `compaction.md`, the hub scans backward using a characters ÷ 4 token estimate. It keeps about `keepRecentTokens` (20,000 by default) and moves the cut past tool results so a call and its results stay together.
- The span starts after any previous compaction summary. Serialized entries use `[User]`, `[Assistant]`, `[Assistant tool calls]`, and `[Tool result (name)]`. Thinking is omitted and each tool result is capped at 2,000 characters.
- A temporary Agent uses the session model with thinking off. It produces a checkpoint with Goal, Constraints, Progress, Key Decisions, Next Steps, and Critical Context.
- The hub backs up the old mirror, then replaces it with the flagged summary and the retained tail. The summary is collapsed by default and records no usage. Totals reflect the retained tail. An established session title does not change.
- Only one compaction may run at a time. Prompt, steer, fork, and rewrite requests reject with “compaction in progress.”
- WebSocket: `{type:"compact", id, keepRecentTokens}` → `{type:"compacted", id, …}`. The client waits up to 10 minutes. A `compacting: true` state frame drives an elapsed-time banner above the composer on all attached devices, even if the request times out.
- Client PUTs to a compacted mirror must start with the summary. Stale pre-compaction copies trigger `put-rejected` and a toast.
- Test: `npm run test:compact`.

## Terminal dock

- Open the bottom dock with the **🖥** header button or **↗ terminal** on a Bash tool row.
- The dock uses prebuilt `@wterm/dom` from `public/vendor/wterm/`. `node vendor-wterm.mjs` bundles the npm tarballs into one ESM file with an inlined ~26 KB Zig WASM core.
- `build.mjs` fails early if the vendored output is missing. The stylesheet is linked statically. esm.sh and jsDelivr are runtime fallbacks only.
- The shell runs in `terminal-hub.mjs`. The client uses JSON frames over `/ws/terminal`. No `node-pty`, native build, or compiler is required.

| Limit | Value |
| --- | --- |
| Replay on attach | 128 KB ring buffer |
| Output coalescing | 30 ms |
| Idle TTL | 15 minutes |
| Sessions | 6 maximum |
| Stdin | 64 KB cap |

### Backend selection

| Backend | When used | Behavior |
| --- | --- | --- |
| MSYS PTY | Preferred; provisioned automatically | MSYS2 `script.exe` gives Bash a real `/dev/ptyN`. Supports nano/vim, native ONLCR, echo, Ctrl+C, and job control. |
| Windows ConPTY | When the MSYS PTY is unavailable | `conhost.exe --headless` gives the shell a real console and forwards VT through the hub's pipes. No download or native module. TTY detection, `stty size`, OSC markers, and nano rendering are verified. |
| Pipes | While provisioning, without a working PTY, or if the PTY bridge dies within 4 seconds of spawn | Starts `bash --noprofile --rcfile data/term-shell.rc -i`. Supports Readline, colored prompts, history redraw, Ctrl+C, and multiline input. No job control or real native console. Grid size is fixed. |

- PTY status is verified rather than assumed. The dock labels `bash — pty (msys)` or `bash — pty (conhost)`. If neither works, it shows “⚠ no pty — nano/vim need one” and the bridge error.
- The MSYS bridge is a ~63 KB executable downloaded once from `repo.msys2.org` into `data/bin/script/`. It links against Git's MSYS, intl, and iconv runtime libraries. The generated shell rc sets `stty` rows and columns instead of relying on the bridge's 80×25 default.
- `winpty` is not used because its headless resize path can get a `0×0` size from a pipe and assert.
- In pipe mode, the hub translates bare `\n` to `\r\n`. Existing `\r\n` and lone `\r` pass through.
- Because pipe mode skips profiles, the hub prepends Git's `usr/bin`, `mingw64/bin`, and `bin` to `PATH`. It sets `HOME`, `SHELL`, `MSYSTEM`, `MSYSTEM_PREFIX`, `_CARCH`, `_CHOST`, `TERM`, `COLUMNS`, and `LINES`.
- OSC 133 prompt and exit markers and OSC 7 working-directory markers feed the status bar. The generated rc emits them in pipe mode; the PTY bridges pass them through.
- If Git for Windows cannot allocate `/dev/ptmx`, repair or reinstall it, or set `PI_WEB_TERM_BRIDGE` to a `script.exe` built for that runtime.
- Run `node tests/term-pty.test.mjs` for a headless diagnosis. Set `PI_REQUIRE_PTY=1` to make a working PTY mandatory.

### Dock controls and tests

- **Exit** sends a kill frame, including while a foreground app is active.
- The touch command bar streams character-by-character value changes. It avoids word-at-a-time composition so Tab completes immediately.
- The key strip includes arrows, Tab, Esc, and **Paste**. Hold ↑ or ↓ to repeat. **Keys** toggles the bar and strip on desktop, where they are hidden by default.
- On a PTY, tapping a character on the cursor's row moves the shell cursor with arrow-key deltas.
- `node term-smoke.mjs` starts a scratch server. It checks cross-origin and guessable-ID rejection, then attach, first prompt, echo, newline translation, replay, reset, and kill.

## Authentication and Origin checks

- The Origin gate covers `/ws/terminal`, `/ws/sync`, `/ws/agent`, and `/api/*` except `/api/health`. The terminal applies the check inside its own size-capped WebSocket server. WebSocket upgrades do not use browser CORS enforcement.
- `PI_WEB_ORIGIN_GATE` defaults to `auto`. In this mode, the Origin check applies to loopback peers. Remote peers must authenticate with the token and can use a custom hostname.
- The loopback token exemption also requires a local `Host`: localhost, the machine hostname, or an interface IP. A loopback reverse proxy serving a public name still needs a token. Changing the gate mode does not change token requirements.
- `/api/exec/tool`, `/api/pi/keys`, and the workspace file endpoints require the token even on loopback.
- Where the Origin gate applies, it compares exact normalized `host:port` pairs. A missing Origin port uses the scheme default (80 or 443). A portless `Host` is checked against the app port and 80/443. IPv6 and trailing dots are normalized; a malformed Origin fails closed. Another localhost port is a different origin.
- Explicit custom origins go in `PI_WEB_TERM_ORIGIN`. Include the public port for a TLS proxy.
- Terminal IDs must be unguessable, at least 16 characters, and not purely numeric. The ID authorizes reattachment for loopback peers.
- To use a custom domain or DDNS name with the default gate, open the site on that name and enter the token under **Settings → Server token**. The browser stores it as `pi.webToken`. No extra Origin configuration is needed in the default mode.
- The UI does not read a token from its page URL. There are no share links or scoped read-only tokens. The server token grants access to sessions and command execution.
- `?token=` is accepted only on WebSocket upgrades, where browser clients cannot set arbitrary headers. Upgrade logs omit the query string. Rejected upgrades log path and host for token (`401`) or Origin (`403`) failures.
- If `/api/sessions` returns `401` or `403`, the UI shows the reason in an amber banner instead of showing an empty list.

## System prompt and diagnostics

- `lib/system-prompt.mjs` resolves the prompt for both the agent hub and `/api/pi/system`. It uses the prompt file when present. The built-in fallback has pi-style `<preamble>`, `<tools>`, `<rules>`, and `<cwd>` sections. See [server documentation](docs/server.md).
- `.pi/WEB_SYSTEM.md` is the self-contained web-agent prompt. It includes standing operator instructions, the web environment, and the explicit `edit` call shape. The web resolver does not load `.pi/APPEND_SYSTEM.md` as an addendum.
- pi's TUI/CLI discovers `SYSTEM.md` and `APPEND_SYSTEM.md` by exact name, not `WEB_SYSTEM.md`.
- The file viewer is where users and the agent can edit `.pi/WEB_SYSTEM.md` and `.pi/APPEND_SYSTEM.md`. The picker allowlists those files and `.pi/SYSTEM.md`; other dotfiles, including `.pi/auth.json`, stay blocked.

| Review task | Reference workflow |
| --- | --- |
| UI code changes | `claude-sonnet-5-high` via `arena_chat` |
| Server, extension, or prompt changes | `grok-4.6-high` |
| Web research | `claude-sonnet-5-search` via `arena_search` |
| Manual chat | The arena.ai tab |

- For bug reports, open the bottom-right floating button and select **Copy Diagnostics**.
- `?reset-storage` clears `localStorage` and IndexedDB. See [client documentation](docs/client.md).

## Cross-device activity and steering

### Live session status

- `/ws/sync` broadcasts `{type:"runtime"}` frames. `/api/sessions` includes the same runtime state: running, idle, or error; turn; current tool; progress preview up to 120 characters; queued prompts; and attached-client count.
- Every runtime emission advances the shared hub sequence. Attach and detach updates also go through `agentHub.emitRuntime` so the client does not discard them as stale.
- The header **activity button** shows the count of active sessions other than the current one. It turns red if any session has an error.
- `AliveSessionsDialog` shows status, title, turn, tool, queued prompts, connected devices, and elapsed time. The title falls back from metadata to `lastText` to `Session <id8>`. Selecting a row opens its session; selecting the current row just closes the dialog.
- **Kill** asks for confirmation for three seconds and sends `POST /api/agent/abort`. The row shows “stopping…” until runtime changes. No-op aborts are silent, and error rows have no Kill button.
- Completed rows stay visible as **✓ done** for two seconds. The footer uses `sessionSync.syncHealthy()` to show live or paused sync.
- Running sessions pin to the full session list with a live preview. A **Resume** banner appears when reopening the app.
- No polling is needed. Detached devices do not receive live deltas. Runtime stays in memory; after a server restart, sessions are idle.

### Follow a conversation to a newer session

- The active session is tab-local. `?session=` is written through `history.replaceState` and is never synced across devices.
- The session list is synced. Server and local metadata are merged and sorted by `lastModified`.
- A server restart or client migration can continue a conversation under a new ID while another tab still shows the old transcript.
- If the open transcript ends in an abort or error, `ChatView` requests `GET /api/agent/continuation/:id`. It looks for a newer session with the same title and more messages in the worker's session list.
- If there is a candidate, an amber banner offers to open it. The tab does not switch automatically.

### Steer a running agent

```text
Steer or Enter ──> hub prompt() checks isStreaming before promptLock
               ──> agent.steer() holds one pending message
               ──> pi-agent-core injects it at the next turn boundary
```

- Steering is available during a server-side run. The current thinking or tool call finishes first. The new message is injected before the next assistant response, not after the whole run.
- All attached devices show the pending message as an amber chip. Updates use `{type:"steering"}` frames and `pendingPrompt` in state snapshots.
- **✎ Edit** cancels the pending send and prefills the composer, including images. **✕ Cancel** sends `steering-cancel`, which calls `agent.clearSteeringQueue()`.
- The queue holds one pending message. If a run fails, an unconsumed message is injected at the start of the next run. Explicit **Stop** clears the agent queue, hub payload, and chip on every attached device.
- Test: `npm run test:steer` (real server and LLM).

## Server logging and shutdown

- `console.log`, `console.warn`, and `console.error` write to both the console and the daily server log. Each file line has an ISO timestamp and level. The boot marker records PID, port, and build.
- `PI_WEB_LOG_DIR` overrides the log directory. If the directory is unusable, logging falls back to console only.
- `SIGINT`, `SIGTERM`, and `SIGBREAK` start a logged shutdown:
  1. Stop the HTTP listener and destroy active connections.
  2. Call `terminalHub.closeAll()` to kill each live Bash process tree.
  3. Call `agentHub.shutdown()` to abort agent runs and flush sessions.
  4. Drain the worker store, then terminate the worker.
  5. Log `[shutdown] complete — bye`.
- A second signal forces exit.
