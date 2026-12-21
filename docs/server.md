# server.mjs — Server internals

Updated 2026-12-21

> See also: [ architecture and module map](architecture.md) · [browser client](client.md) · [terminal protocol and security](terminal.md)

## Configuration and `.env`

- Precedence: exported environment → `PI_WEB_ENV_FILE` → `.env` beside `server.mjs` or the executable → `.env` in the launch directory → built-in defaults.
- The boot loader in `server.mjs` runs before configuration is read. It preserves existing environment values, accepts optional `export` prefixes, and logs the selected file.
- No environment variables are required. See `.env.example` for the complete list.

| Setting | Default or behavior |
|---|---|
| `PI_DIR` | `~/.pi` on every platform |
| `PI_WS` | A configured workspace directory is created if missing |
| `PI_WEB_LLM_CONCURRENCY` | `2`; a global semaphore in `agent-hub.mjs` limits in-flight LLM calls across sessions |

## Authentication and browser-origin checks

### Credentials and peer trust

- `server.mjs`: `AUTH_TOKEN` comes from `PI_WEB_TOKEN`, then `data/auth-token.txt`. If neither provides a token, the server generates 24 random bytes, encodes them as base64url, and persists the result with the platform's default file mode. The boot log prints the path, not the token.
- `requestToken()` reads `x-pi-web-token`. It accepts `?token=` only on `/ws/*`, where browser WebSocket clients cannot set custom headers. HTTP query tokens are rejected. Keep token-bearing WebSocket URLs out of logs and shared links.
- `tokenMatches()` checks length before using `crypto.timingSafeEqual`.
- `authorized()` exempts a request from the token check only when both `isLoopback()` and `isLocalHost()` pass. A reverse proxy connecting over loopback with a public `Host` does not qualify.
- `isLoopback()` uses the socket's `remoteAddress`: `127.0.0.1`, `::1`, or `::ffff:127.0.0.1`. It ignores `X-Forwarded-For`.
- `isLocalHost()` uses `LOCAL_NAMES`: localhost, the machine hostname, and local interface addresses. `hostName()` lowercases names, strips trailing DNS dots and ports, and brackets IPv6. Extra allowed origins do not grant the token exemption.

### Host and Origin matching

- `server.mjs`: `browserOriginAllowed()` requires a matching `Host` and, when present, a matching `Origin`. `ALLOWED_HOSTS` contains exact host-and-port entries. It does not use suffix or substring matching.
- Built-in entries cover `localhost`, `127.0.0.1`, `[::1]`, `os.hostname()`, and non-internal interface addresses at the app port. IPv6 addresses are bracketed and zone IDs are stripped.
- `PI_WEB_TERM_ORIGIN` adds entries. Schemes are stripped, bare IPv6 is bracketed, and an omitted port defaults to the app port.
- `hostCandidates()` and `headerHostAllowed()` normalize trailing DNS dots and try a portless `Host` at the app port, 80, and 443. An `Origin` without a port uses its scheme default: 80 for HTTP and 443 for HTTPS. List a public TLS proxy as `name:443`.
- A malformed or opaque `Origin`, including `null`, fails closed. The terminal hub receives the same matching predicate as `originAllowed`; see [terminal.md](terminal.md) for its upgrade policy.
- The allowlist is a browser boundary, not a defense against local processes that can set their own headers.

### Gate modes and scope

| `PI_WEB_ORIGIN_GATE` | `server.mjs`: `originGateApplies()` |
|---|---|
| `auto` (default) | Checks loopback peers. Token-authenticated remote peers can use a custom hostname without adding it to the allowlist. |
| `strict` | Checks every peer. |
| `off` | Disables the common gate. Boot logs a warning and adds a second warning if `HOST` is a wildcard. Loopback token exemptions still apply, so disabling the gate removes DNS rebinding protection from those routes. |

- The first `app.use` in `server.mjs` applies blanket authorization and the applicable origin gate to `/api/*`, except `/api/health`. Failed authorization returns `401`. API errors are always logged; successful requests are logged in debug mode.
- The gate mode does not alter `authorized()` or any route-specific check. The [endpoint table](#endpoints) is the reference for token requirements.
- `/ws/sync` and `/ws/agent` use the upgrade flow below.

## Upgrade routing

1. `server.mjs`: `serve().on("upgrade")` runs `authorized()`. An unauthorized upgrade gets `401`, then the socket is destroyed.
2. For `/ws/sync` and `/ws/agent`, check a present `Origin` with `browserOriginAllowed()` only when `originGateApplies()` is true. With no `Origin`, authorization still applies but there is no browser-origin check.
3. `/ws/sync` and `/ws/agent` share a WSS with a 25 MB `maxPayload`. `/ws/terminal` delegates to `terminalHub.handleUpgrade()`; see [terminal.md](terminal.md). Unknown paths are destroyed.

## Endpoints

JSON unless noted. **Blanket** means `authorized()` plus the applicable browser-origin gate. **Always token** adds a matching token even for loopback requests to a local `Host`. **Env-token check** denotes the extra check when `PI_WEB_TOKEN` is configured.

| Route | Auth | Notes |
|---|---|---|
| `GET /api/health` | None | `{ok, bootId, buildId, piDir}`. `buildId` comes from the hashed bundle filename. |
| `GET /api/version` | Blanket | Server identity and build IDs. |
| `GET /api/pi/config` | Blanket | Rebuilds the [provider catalog](#provider-catalog). Returns providers, models, `origin`, `keyless`, and defaults. |
| `GET /api/pi/system` | Blanket | [System-prompt resolution](#system-prompt-resolution). |
| `GET /api/pi/keys` | **Always token** | Returns all resolved provider keys, including placeholders. No client call path uses it. |
| `POST /api/pi/key` | Blanket + env-token check | `{provider}` → `{provider, key, keyless?}`. `404` only when nothing resolves; may return a keyless placeholder. |
| `POST /api/pi/key-set` | **Always token** | `{provider, key}`. Provider matches `[A-Za-z0-9._-]+`; key is at most 4096 characters. Writes `.pi/auth.json` atomically via temp file and rename, with mode `0600`. Calls `refreshModelsStore()` and triggers discovery. Never logs or echoes the key. |
| `POST /api/pi/key-remove` | **Always token** | `{provider}`. Removes only that `auth.json` entry and refreshes the catalog. Returns `removed:false` if absent. A `models.json` entry still applies. |
| Token read and rotate routes | **Always token** | Token management handlers in `server.mjs`. |
| `GET /api/sessions` | Blanket | Metadata only. Worker `list` uses `listCached()` with a 1 s cache. `?kind=all` includes peer sessions. |
| `POST /api/sessions` | Blanket | Returns a fresh `crypto.randomUUID()` without creating a session. |
| `GET /api/exec/tools` | Blanket + env-token check | Tool definitions without `execute`; bash advertises `stream:true`. |
| `POST /api/exec/tool` | **Always token** | [Exec bridge](#exec-bridge). |
| `GET /api/ws/files?path=` | Blanket | [Workspace directory listing](#workspace-file-endpoints). |
| `GET /api/ws/file?path=` | **Always token** | [Workspace file content](#workspace-file-endpoints). |
| `GET /api/ws/search?q=&dir=&perFile=&limit=` | **Always token** | [Workspace search](#workspace-search). |
| `GET /api/debug/state` | Blanket + same-origin Origin check | Boot/build IDs, counters, and the last 20 `execAudit` entries. |
| `ANY /api/proxy`, `/api/proxy/*` | Blanket + proxy Origin check | [LLM proxy](#llm-proxy). |
| `POST /api/agent/*`, `GET /api/agent/session/:id`, `GET /api/agent/events` | Blanket | [Agent hub](#server-side-agent-hub). Events use SSE. |
| `GET /api/agent/session/:id/search?q=&limit=&afterSeq=` | Blanket | [Whole-session search](#whole-session-search). |
| `GET /api/peer/roles` | Blanket | Effective [peer roles](#subagents-and-peers). |
| `GET /api/agent/session/:id/peers` | Blanket | Peer snapshot and remaining budget. |
| `POST /api/agent/session/:id/peers/:peerId/{stop,extend,steer,retry}` | Blanket + parent-session scope | [Peer control](#peer-status-and-control). |
| `POST /api/server/shutdown` | **Always token** + loopback + local `Host` | Checks any supplied Origin even with the common gate off. See [Stop CLI](#stop-cli). |
| `GET /`, `GET *` | None | Injected entry page and [static serving](#static-serving). |
| `WS /ws/sync`, `WS /ws/agent` | [Upgrade authorization and origin gate](#upgrade-routing) | Session sync and agent events. |
| `WS /ws/terminal` | See [terminal.md](terminal.md) | Terminal upgrade and protocol. |

## Find

### Whole-session search

- `lib/session-search.mjs` searches the same sequence space as `/range`. An attached session uses `agentHub.getRange(id, {})`; a cold session reads the session-worker JSONL mirror. The search is not limited to the client’s loaded window.
- Search includes user and assistant text parts only. It excludes thinking and tool results.
- Matching uses case-insensitive substrings, not regex. Whitespace is collapsed before matching so offsets align with snippets. A message contributes at most three hits; `limit` is capped at 200.
- Response: `{q, source, rewriteSeq, messageCount, scanned, truncated, hits}`. `source` is `live` or `jsonl`.
- Hit: `{seq, role, turn, turnStartSeq, turnEndSeq, summary?, snippet, matchStart, matchLen}`. Use `seq` with `/range` to jump to the hit.
- `rewriteSeq` identifies the hub generation and is `null` for a mirror read. Edit, retry, restore, or compaction can stale the results. Append-only updates do not invalidate existing hits.
- Test: `npm run test:search`.

### Workspace search

- `server.mjs` validates the requested directory with `assertInsideRoots()` and the dot-segment gate. It uses `spawn(rgBin(), rgArgs(q))` from `lib/rg-json.mjs`. Query text is passed as argv, never via a shell.
- Ripgrep uses `--json -F -i`, honors `.gitignore`, and excludes `.git`. Defaults and caps include 20 matches per file, 400 matches total, 5 s wall time, and 4 MB output.
- `c.req.raw.signal` kills the child on disconnect. Exit code `1` is an empty result, not an error.
- Hits use workspace-relative paths. JSON output avoids parsing ambiguities with Windows drive letters.
- Lookup order: `PI_WEB_RG` → `<PI_DIR>/bin/rg.exe` → `PATH`. A missing binary reports “ripgrep is not available.”
- Test: `npm run test:rgjson`.

## Provider catalog

- `lib/pi-catalog.mjs` builds `piModelsStore`: `name → {name, baseUrl, api, models, apiKey, keyless, origin}`.
- `server.mjs`: each `GET /api/pi/config` calls `refreshModelsStore()`. It builds a new map, then swaps it into `hubRef.modelsStore` in one assignment. Edits to `.pi/models.json` do not require a restart.
- `clientProviders()` supplies public catalog metadata. `agent-hub.mjs`: `AgentHub._getModel()` resolves the model used for a run.

| Source | Role |
|---|---|
| pi-ai built-ins (`getBuiltinModels()`) | Metadata baseline for providers the user configures or authenticates |
| `.pi/models-store.json` | pi's cached discovery; overrides built-in metadata per model ID |
| `.pi/models.json` | User configuration: `{providers:{name:{baseUrl,api,apiKey,models,modelOverrides}}}`. Adds providers and overrides cached or built-in models per ID. |
| `.pi/auth.json` | Adds authenticated providers; catalog sources fill in their models |

### Catalog and credential rules

- Merge per model ID, not per provider list. Models not replaced by the user survive. Drop a provider only if it has no models across the sources.
- Models inherit provider `api` and `baseUrl` where omitted. Missing `cost` defaults to zeroes for pi-ai's cost calculator.
- `readJsonTolerant()` retries parsing `models.json` after stripping comments and trailing commas. Recovery warnings and hard parse errors are logged once per changed invalid version. A successful strict parse rearms diagnostics. See `tests/tolerant-json-log.test.mjs`.
- `resolvedKeys()` uses `auth.json` first, then `models.json` `apiKey`. The latter can be literal or interpolate `$NAME` or `${NAME}`.
- For a provider declared in `models.json`, `"none"`, `""`, `"null"`, or an absent `apiKey` can resolve to the keyless placeholder `none`. It reaches the upstream as `Authorization: Bearer none`, satisfying the pi-ai client's nonempty-key requirement for endpoints that need no credential.
- Providers absent from `models.json` never receive the placeholder. A `!command` key is never treated as keyless. Missing required credentials remain errors.
- `clientProviders()` removes `apiKey` and `api_key` from model records and does not serialize the provider-level key. This rule covers catalog output, not the credential endpoints.
- `lib/thinking-levels.mjs` preserves `thinkingLevelMap`, removes `null` entries, and retains default `off` through `high` levels when omitted. With a map, `xhigh` and `max` are opt-in. Without a map, the six levels from `off` through `xhigh` apply. Session restore, model changes, and `setThinkingLevel()` clamp to supported effort.
- Tests: `npm run test:catalog`, `npm run test:keyless`, `tests/pi-catalog-keyless.e2e.mjs`.

### Google and provider selection

- **Google compatibility:** `lib/pi-catalog.mjs` normalizes Google models to `openai-completions` at `https://generativelanguage.googleapis.com/v1beta/openai` unless `models.json` explicitly selects another API. This uses pi-ai's OpenAI client without constructing the bundled `@google/genai` stub. An explicit native `google-generative-ai` API and custom base URL are preserved. The compatibility endpoint gets `compat.supportsStore: false` because it rejects `store`.
- **Gemini tool routing:** `lib/google-generative.mjs` sends tool turns through native `generateContent` and preserves `thoughtSignature` on each function call and its matching response. The native ID lives inside `functionCall`. Plain chat uses the OpenAI-compatible path by default.
- **Catalog deduplication:** `clientProviders()` deduplicates model IDs and display names across sources; the hub retains aliases. `canonicalModelId()` removes the discovery prefix `models/`. The native URL builder also strips it.
- **Unsigned Gemini calls:** The native adapter uses Google's `skip_thought_signature_validator` fallback for unsigned calls, including imported history. It preserves real signatures whenever present.
- **Blocked providers:** `PI_WEB_BLOCKED_PROVIDERS` removes providers from public output and the hub map. It defaults to `github-copilot`; `none` disables the blocklist. `AgentHub._getModel(id, provider?)` prefers the explicit provider, then one with a credential. `set-model` can carry both model ID and provider.
- Tests: `npm run test:catalog`, `npm run test:pikeys`, `npm run test:google`.

### Provider model discovery

- `server.mjs` starts discovery asynchronously at boot and repeats it at the `PI_WEB_MODEL_DISCOVERY_MS` interval, which defaults to 30 minutes. Runs cannot overlap.
- `lib/provider-models.mjs` requests `GET {baseUrl}/models` with the provider's own key for each usable provider with a base URL.
- A discovered ID never replaces one already configured. New entries inherit the provider's API and base URL, use the first model as a template including headers, and set `reasoning:false` and `discovered:true`. `maxAdd: 300` bounds each catalog merge.
- `updateDiscoveredModels()` unions successful lists with the last-known-good IDs. HTTP errors, timeouts, and empty lists retain prior IDs with `stale:true`. Changing the base URL or credential resets the set.
- The module-level discovery map is reapplied by `refreshModelsStore()`. Both catalog output and hub resolution see the merged list.
- `/api/pi/config` exposes discovery metadata, not credentials:

  | Field | Meaning |
  |---|---|
  | `provider` | Provider name |
  | `found` | Cumulative known IDs |
  | `live` | IDs in the latest response |
  | `added` | Newly added IDs |
  | `at` | Last successful discovery |
  | `checkedAt` | Last attempt |
  | `stale`, `error` | Freshness and failure details |

- Tests: `npm run test:provmodels`, `npm run test:discovery`.

## System-prompt resolution

- The hub and `GET /api/pi/system` share `lib/system-prompt.mjs`. `projectDir` is `PI_WS` or the parent of `PI_DIR`. Set `PI_WS` for worktrees where that parent is not the workspace.
- `projectNeedsTrust()` checks for a symlinked `.pi` or project resources: `settings.json`, `mcp.json`, `extensions`, `skills`, `prompts`, `themes`, `SYSTEM.md`, or `APPEND_SYSTEM.md`. `isProjectTrusted()` walks up from the project directory for `.pi/trust.json` entries and fails closed on unreadable trust data.
- `effectiveSystemPrompt()` uses the first eligible file below. Each file has a 1 MB content cap.

  | Priority | Candidate | Trust |
  |---|---|---|
  | 1 | `agentDir/WEB_SYSTEM.md` | Web-only override; no project trust gate |
  | 2 | `projectDir/.pi/SYSTEM.md` | Subject to project trust |
  | 3 | `agentDir/SYSTEM.md` | Global fallback |

- The web path does not read `APPEND_SYSTEM.md`.
- Without an eligible prompt file, the resolver composes a built-in prompt with `preamble`, `tools`, `rules`, `docs`, and `cwd` sections.
- `/api/pi/system` returns the file candidates with server-computed `wins` flags. `effective.text` is the exact selected prompt; `effective.source` is `file` or `builtin`.
- Test: `npm run test:sysprompt`.

## Extension loader

- `server.mjs`: `loadPiExtensions()` stages `AGENT_DIR/extensions/*.{ts,js}` under `data/ext-loader/extensions/` and dynamically imports the files.
- The stage contains an `@earendil-works/pi-coding-agent` shim. Its `index.mjs` exports `defineTool = t => t`.
- `stageRuntimeModules()` links the packaged `runtime/node_modules` tree: junction on Windows, directory symlink elsewhere, copy as fallback. The default tree contains a minimal `pi-ai` package with esbuild-bundled `Type`; there is no separate `typebox` directory. OpenAI and the full pi runtime stay in the server bundle. `PI_WEB_RUNTIME_MODULES` can select a fuller resolver tree.
- `mod.default(pi)` gets a proxy. `registerTool` adds tools to `extensionTools` with `_from`, `cwd`, and `agentDir`. Unsupported `pi.*` operations return a no-op that warns on each call.
- Boot does not await extension loading. An early `/api/exec/tools` can omit extension tools; import failures are reported via `extensionErrors`.
- Extensions are trusted executable code, as in the pi TUI. They are not sandboxed.

## Builtin tools

### Shared helpers in `server.mjs`

| Helper | Contract |
|---|---|
| `normalizePathArg()` | Removes wrapping quotes or backticks, including curly quotes. Expands `~`, rewrites Git Bash `/c/...` paths, and collapses over-escaped backslashes. |
| `assertInsideRoots(path, {mustExist})` | Resolves relative paths from `WORKSPACE_DIR`. Realpaths the nearest existing ancestor and requires containment in the realpathed workspace or agent directory. Rejects symlink and `..` escapes. A check-to-use race remains. |
| `withFileMutationQueue(filePath, fn)` | FIFO per realpath. `mutationRegistration` serializes queue registration. Different files can mutate in parallel. |
| `truncateTail(text, maxLines, maxBytes)` | Keeps the last lines within the byte cap. On truncation, spills the full text to `os.tmpdir()/pi-web-bash-*.log` and reports the path. |

### Read and write

- **`read_file`:** 2 MB cap. `offset` is one-based; `limit` defaults to 400 and clamps to 1–2000. Lines have `N| ` prefixes and a continuation hint when needed. PNG, JPEG, GIF, WebP, and BMP extensions are refused with a pointer to `read_img`.
- **`read_img`:** Returns an image content block and a note with dimensions, decoder, and estimated tokens. It sends PNG for PNG input and otherwise defaults to JPEG quality 80 when encoding. Images are resized to a longest edge of 1568 by default. `maxEdge` and `quality` are per-call arguments; `PI_WEB_READ_IMG_MAX_EDGE` sets the default edge. `PI_WEB_READ_IMG=0` or `resize:false` sends original bytes.
- **Image decoding:** `read_img` lazily loads `@silvia-odwyer/photon-node` for JPEG, PNG, WebP, and GIF with Lanczos3 resizing across platforms. If unavailable, the pure-JS PNG fallback uses `zlib` and box resizing. No Python or OS tools are required. Header sniffing reads PNG, JPEG, GIF, WebP, and BMP dimensions without decoding. pi-ai's `ModelImageInputLimits` is schema metadata, not a resizer.
- **`write_file`:** 2 MB content cap. Uses the mutation queue. `createDirs` opts into recursive directory creation; `ENOENT` includes a retry hint.
- Test: `npm run test:read-img`.

### Edit

`server.mjs`: `builtinTools.edit` adapts pi's edit behavior and reports every repaired argument.

1. Accept `edits` as a single object, a JSON string with up to two encoded wrappers, or legacy flat `{oldText,newText}`. Repair JSON-string items, bare old-text deletions, numeric and boolean entries, and aliases such as `old_string` and `new_string`.
2. Recover the path from `file`, `file_path`, `filePath`, a `{path}` object, or `edits[].path`. Reject conflicting paths and strip stray keys. Report repairs with `Repaired malformed call:`. Missing or empty `oldText` fails early with prepend or `write_file` guidance.
3. Require an existing path inside the roots and cap reads at 10 MB. Strip the BOM for matching, detect CRLF, and normalize to LF.
4. Try exact text, text without `N| ` or `N: ` prefixes, collapsed backslashes, then both repairs. Each edit must be unique and non-overlapping. Fuzzy matching normalizes NFKC, trailing whitespace, curly quotes, dashes, and nonbreaking spaces. `applyReplacementsPreservingUnchangedLines()` keeps unchanged lines verbatim.
5. The line-fuzzy fallback compares trimmed lines in sliding windows. Ambiguity reports matching line numbers. Non-overlapping edits splice bottom-up, rebasing relative indentation onto the file's indentation with tabs treated as roughly four spaces.
6. Match failures include attempted forms, a whitespace-visible first `oldText` line, and a `read_file`-style excerpt near a possible anchor. Reject no-ops. Restore the BOM and original line endings on write. `details` includes the context diff, unified patch, `firstChangedLine`, and `matchForm`.

### Bash

- `server.mjs`: `builtinTools.bash` spawns the verified `BASH_PATH` with `-c` in `WORKSPACE_DIR`. `PI_WEB_BASH_SHELL` overrides the binary. `getShellEnv()` prepends the pi bin directory, the shell directory for MSYS DLL resolution, and the running Node directory to `PATH`.
- Each stream has a best-effort raw spill capped at 256 MB and a `StringDecoder` ring retaining the last 256 KB. The decoder carries partial multibyte sequences across chunks.
- `pushPartial()` sends the first update immediately, then throttles to 250 ms. Partial snapshots are capped at 100 lines and 16 KB.
- `waitForChildProcess()` waits for process exit and stream end or 100 ms of stream inactivity. Chunks rearm the inactivity timer. One finalize guard prevents duplicate completion.
- Abort or timeout calls `killProcessTree()`. Windows uses the absolute System32 `taskkill` path with `/F /T /PID`, detached, and consumes errors. See [Exec bridge](#exec-bridge) for the effective bridge timeout.
- Output removes unsafe control characters. Nonzero exit codes are normal results with `exit <code>` and `details.exitCode`. Spawn failures, timeouts, and aborts yield `isError:true` with partial output. A spill is deleted when the inline tail is complete.

### Fetch

- `server.mjs`: `builtinTools.fetch` performs a server-side GET using the [LLM proxy's target, DNS, and redirect safeguards](#llm-proxy).
- Streams at most 3 MB, then cancels the body. HTML is detected by content type or an opening `<`. `lib/hp2.mjs`: `stripBoilerplate()` uses domain-specific content selectors, token-based chrome removal, and code-fence protection.
- JSON and text pass through. `raw:true` disables conversion. An empty extraction falls back to the raw body.
- Returns the first 50 KB inline. Larger output, or a body truncated at 3 MB, spills to `data/tmp/fetch/<slug>-<ts>.md`. The slug uses the hostname and path. Spilling prunes files older than seven days and returns the saved path for further reading.
- Non-2xx status responses are content. Invalid URLs, disallowed destinations, timeouts, and aborts produce `isError:true`. The timeout defaults to 20 s, clamps at 60 s, and honors the tool signal.
- Test: `tests/fetch-tool.test.mjs`. The positive fetch case requires network access.

## Exec bridge

- Auth: see [Endpoints](#endpoints). `server.mjs` applies the `PI_WEB_TOOLS` allowlist and uses the same tool objects as the hub.
- Params may be a JSON-encoded object. Null and arrays are wrapped as `{value}`.
- `execAudit` retains the last 50 `{at, tool, params, outcome}` entries. `params` is capped at 300 characters; `outcome` is updated after execution.
- Both paths have an effective **120 s** timeout, including bash.

| Path | Behavior |
|---|---|
| Streaming (`body.stream && name === "bash"`) | NDJSON `ReadableStream`. Sends `ping` every 15 s, `{type:"partial", partialResult}` updates, and a final `{type:"result"}`. Combines timeout and disconnect signals; disconnect kills the process tree. |
| Plain | Calls `tool.execute(uuid, params, AbortSignal.timeout(120000))`. Thrown tool errors return HTTP `200` with `isError:true` so the model sees a failed tool result. |

## Workspace file endpoints

- `GET /api/ws/files`: `assertInsideRoots()` requires an existing directory. `hasDotSegment()` rejects dot segments with `403`; `isPromptViewPath()` permits listing `.pi` itself and viewing the allowlisted prompt files. `readdirSync({withFileTypes:true})` drops other dot entries. Each entry includes size and mtime and is sorted by name, directories first.
- Listing paths are workspace-relative with `/` separators. `stripWs()` replaces absolute workspace paths with `~` in errors.
- `GET /api/ws/file`: 8 MB cap. `IMAGE_MIME` identifies image extensions and returns base64. Other files use an 8 KB NUL sniff; binary content gets `400`.
- See [Endpoints](#endpoints) for route-specific auth.

## LLM proxy

### Target and connection checks

- `server.mjs`: `buildTarget()` decodes `?url=` once and can append the path suffix after the mount. Only HTTP and HTTPS are accepted.
- `proxyTargetBlocked()` and `dottedFromInet()` reject private, loopback, link-local, metadata, carrier-grade NAT, benchmark, multicast, and reserved targets. They also reject `localhost`, `.local`, and `.internal` names.
- Host checks normalize legacy numeric IPv4 forms, IPv4-mapped IPv6, expanded loopback and unspecified IPv6, and trailing DNS dots. The same checks apply to every redirect.
- `llmAgent` installs `proxyLookup()` as `connect.lookup`. It resolves with `all:true` and filters every result through `ipAddressBlocked()`. Address checks cover loopback, private and shared ranges, link-local, ULA, multicast, unspecified ranges, mapped or compatible IPv4, and 6to4-embedded IPv4. Unparseable addresses fail closed.
- If no allowed address remains, the connection fails. `handleProxy()` unwraps `err.cause.message` to surface the reason. The connection uses only the allowed lookup results, not a second DNS lookup. TLS SNI and certificate checks still use the original hostname.
- Keep hostname and resolved-address classification separate: rules for literal hosts are not a substitute for checking each address returned by DNS.
- Residual risk: a public IP may route internally through NAT hairpinning or DNAT. The per-request Undici dispatcher does not use environment-proxy settings by default.

### Forwarding and streaming

- `handleProxy()` checks a supplied Origin against `new URL(c.req.url).origin`. This host-derived check supplements the common browser-origin gate. No `Access-Control-Allow-Origin` header is added.
- `linkAborts()` combines the request signal, incoming `aborted`, and premature outgoing `close` in one controller.
- `passRequestHeaders()` removes hop-by-hop headers, cookies, and `x-pi-web-token`, among others. It forces `accept-encoding: identity`. The inbound body is buffered under the 25 MB `MAX_INBOUND` limit.
- `undiciFetch` uses a pinned agent: 16 connections, pipelining 1, 30 s keep-alive and connect timeout. Header and body timeouts are disabled for SSE.
- Redirects are manual, with at most five hops. Recheck protocol and host on each hop and resolve through the same guarded dispatcher. The initial request forwards caller `Authorization` by design; a cross-host redirect removes it. A `303`, or a `301`/`302` on POST, changes the method to GET and drops the body.
- `pinAndPipe()` streams `upstream.body` through a `ReadableStream`. Its watchdog checks every 5 s and cancels the reader with `upstream stalled` after `PROXY_IDLE_MS` without bytes, 150 s by default. Abort cancels the reader and closes the stream.
- `passResponseHeaders()` drops `set-cookie` and other excluded headers. It sets `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no`.

## Static serving

- `server.mjs`: `getIndexHtml()` injects manifest-hashed JS and CSS asset names into `index.html`. It caches the rendered page by manifest mtime and serves it with `no-cache`.
- `app.get("*")` is registered after the API routes. It decodes the path, rejects API prefixes, and requires prefix containment under `PUBLIC`. This is not a realpath check.
- Static files use weak `W/"size-mtime"` ETags, `304` handling, and `Cache-Control: no-cache`. Files over 2 KB can use precompressed `.br` or `.gz` variants if accepted.

## Session worker store

- `session-worker.mjs`: JSONL starts with metadata, then one message per line. The worker caches `{metadata, messages}` by ID.
- The first `list`, `get`, or `put` calls `loadFromDisk()`. It reads `*.jsonl` and `*.json` from `sessionsDir`, skips corrupt files, and cleans up stale `.tmp` files.
- `putOne()` serializes writes per ID. Each write uses a unique timestamp-and-random temp path, then renames it into place. Failed writes clean their own temp files. `delOne()` drops the per-ID chain.
- `session-id.mjs`: both threads enforce `SESSION_ID_RE` (`^[A-Za-z0-9_-]{1,80}$`).
- `server.mjs`: `storeOp()` assigns a monotonically increasing request ID and resolves or rejects the matching pending promise on worker reply.

## `/ws/sync` hub

- `server.mjs`: `syncConn` maintains clients and their per-client watch sets. A 20 s ping/pong sweep terminates missed-pong clients. Inbound frames obey `MAX_INBOUND`; outbound delivery respects the 4 MB `MAX_BUFFERED` threshold.

| Input | Behavior |
|---|---|
| `list` | Lists metadata through the 1 s cache. |
| `put` | Validates the ID. Accepts `{jsonl}` or legacy `{data:{messages}, metadata}`. Converts legacy messages line by line and increments `legacySyncPuts`. |
| `get` | Returns `{type:"session", id, data:{messages}, metadata, jsonl}`. |
| `watch` | Adds the ID to the watch set and calls `pushWatched()` immediately. |
| `delete` | Deletes the stored session. |

- After `put`, `broadcastSessions()` invalidates `listCache` and coalesces list broadcasts over 300 ms. `pushWatched(id)` sends watchers the same session frame shape as `get`.

### Runtime status frames

- `agent-hub.mjs` keeps runtime in memory: `status`, `startedAt`, `turn`, `currentTool`, `lastText`, and `pendingPrompts`. Lifecycle boundaries and assistant `message_end` call `onRuntimeChange`.
- `server.mjs`: `sendRuntime()` immediately sends `{type:"runtime", runtime:{...rt, clients}}` to all sync clients. It bypasses list coalescing and caching. Sequence numbers distinguish stale updates; `discard()` sends an idle frame with the maximum sequence.
- `enrichedSessions()` adds non-idle runtime to sync session lists and `GET /api/sessions`. Idle is represented by absence. A restart leaves all sessions idle.

## Server-side agent hub

### Core loop and attach

- `agent-hub.mjs` runs one agent per session. This is the default chat path. The model loop and tools stay server-side.
- `server.mjs` wires `getTools()` to the in-process builtins and extension tools, `getApiKey` to server-side credentials, and `effectiveSystemPrompt()` to the shared resolver. `defaultModelId` comes from pi's `settings.json` `default_model`.
- Hub events carry sequence numbers. `/ws/agent` broadcasts them; `onEvents()` exposes the same session through a per-session subscriber set for SSE.
- `AgentHub.attach()` subscribes first. It buffers events on the entry while awaiting `_ensureEntry()` and building the snapshot. It then sends the snapshot and buffered events, deduplicating by sequence. Fresh sessions receive an initialized hub entry even without a mirror.
- `_ensureEntry()` only fills a transcript with no non-system messages. It never overwrites a live transcript. A successful read or a store miss marks `entry.hydrated`; a read error leaves it false so a later call can retry. `getSession(id, {messages})` marks a caller-supplied transcript hydrated.
- Attach and `getState()` carry the title independently of the message window. Cold hydration takes the stored title. If absent, the hub derives it once from the full initial transcript. Compaction preserves it.
- Test: `npm run test:hydration`.

### Steering

- `prompt()` repairs dangling tool calls and inlines composer images for queued follow-ups.
- It checks `isStreaming` before acquiring `promptLock`, which serializes whole runs. While streaming it accepts one follow-up via `agent.steer()` and rejects a second. `followUpCount` enforces depth one. The follow-up enters at the next turn boundary, after the current thinking or tool call.
- `pendingPrompt` holds the payload and exact message reference used to track consumption. State snapshots include it; `emitSteering()` sends `{type:"steering"}` updates to all devices. Attach buffers these updates like other events.
- `cancelSteering()` clears the agent queue and hub tracking. Without cancellation, a pending follow-up survives abort or error and is consumed at the next run's initial steering poll.

### Persistence and transcript changes

- `persist()` writes through the session worker. User-message ends persist immediately. Other writes debounce at 400 ms with a 2 s maximum wait.
- `_writeSession()` preserves full message fields, including `toolCallId`, error, `stopReason`, and usage. Image bytes follow the separate [image retention](#image-retention) policy.
- `getSession()` calls `normalizeRestoredMessages()`. It relinks orphan tool results to the preceding assistant's calls in order, removes still-unmatched calls, and drops unmatchable results. The normalization is idempotent.
- Idle entries are eligible for eviction after 30 minutes, with a flush first, or by LRU beyond `HOT_AGENT_CAP + 5`. Streaming entries are never evicted. `flushAll()` supports bulk flush.

| Method | Behavior | WebSocket |
|---|---|---|
| `forkSession(id, keepCount)` | Copies `messages[0..keepCount)` into a new UUID session. Loads a cold transcript via `loadMessages`, records `forkedFrom`, and persists immediately. Leaves the source untouched. | `fork` → `forked` |
| `rewriteSession(id, keepCount)` | Idle-only in-place truncation. Clears queued steering, forces persistence, and uses `broadcastState()` to send a full resync. | `rewrite` → `rewritten` |
| `compactSession()` | Idle-only iterative summarization. Backs up the mirror before replacing older history and retains the recent tail. | `compact` → `compacted` |

- Fork and rewrite requests carry `id` and `keepCount`. Mirror headers carry `version:1` and optional `forkedFrom`. The mirror is linear; pi's own v3 format uses an `id`/`parentId` tree. Forking preserves a branch without changing the source mirror.
- `compactSession()` walks backward using a characters ÷ 4 estimate and `keepRecentTokens` (default 20,000). It advances the cut past tool results to preserve call/result pairs. The span starts after any existing `isCompactionSummary`.
- `serializeConversation()` excludes thinking and caps tool results at 2,000 characters plus a marker. The injected `summarize` function in `server.mjs` uses a throwaway agent on the session model, thinking off, and a structured prompt from Goal through Critical Context.
- Compaction inserts a user-role `isCompactionSummary` message with no usage. `backupMirror()` writes under `data/tmp/precompact/`. While `entry.compacting` is set, prompt, steer, fork, and rewrite are rejected. Bumping `mutateEpoch` invalidates queued prompts.

### Retry and auto-retry

- `retry(id, {reason})` requires an idle, non-compacting session and takes `promptLock`. `_dropFailedTail()` removes trailing failed or aborted assistant messages and orphaned results. It repairs dangling tool calls.
- `agent.continue()` resumes from the repaired transcript. Completed tool calls are not rerun. If the remaining tail requires a user turn, retry drops the last user message before resending it so it appears only once.
- If no failed tail was dropped, retry returns `{ok:false, reason:"nothing to retry…"}`. It does not regenerate a healthy turn. Parked edit versions in `data/sessions/<id>.versions.jsonl` are untouched. WS `retry` acknowledges with `retried`; run events stream normally.
- `setAutoRetry({enabled, attempts=5, delayMs=3000, maxDelayMs=30000})` configures the hub. It starts enabled, including for REST prompts and peers without an attach. Attach-time settings can override it.
- `_maybeScheduleAutoRetry()` runs after `agent_end`. A failure can be `stopReason:"error"` or a bare `errorMessage`. `_isRetryableError()` selects transient cases such as rate limits, quota or overload responses, 5xx, resets, and timeouts. It excludes auth and context-overflow failures.
- The default schedule in `agent-hub.mjs`'s auto-retry path is **3 s, 6 s, 9 s, 10 s, 30 s**; later attempts repeat the last step. Custom base delays use exponential backoff. Jitter is 10–20%, capped at 5 s. `Retry-After` takes precedence up to five minutes.
- An admission response containing `queue max_wait_ms limit reached` describes a queue cap, not a retry delay. The scheduler does not use those numbers as a sleep and skips the first 3 s step. This admission failure means generation did not start; a mid-stream failure instead requires partial-tail cleanup.
- A refused or thrown retry dispatch is logged and can schedule the next attempt. `entry.retryAttempts` caps the chain and resets on success or user action. Runtime reports the actual countdown.
- Abort, discard, shutdown, prompt, edit, and manual retry clear timers. Stale chains are ignored.
- Test: `tests/retry.test.mjs`.

## Data reduction on the agent path

- Stream reduction is off by default. `server.mjs`: `agentConn` handles `setDataReduction` and stores the reducer on `ws.__reducer`. The per-socket broadcast loop calls `transform()` before sending.
- `lib/thinking-flush.mjs`: `resolveStreamPolicy()` selects per-kind policies; `createThinkingGate()` enforces them. `lib/stream-reduce.mjs` applies them per socket. `lib/data-reduction.mjs`: `coalesceTurn()` is a benchmark and test helper, not the live buffering bound.
- Client-side image preparation is documented in [client.md](client.md).

```jsonc
c→s { type: "setDataReduction", id, net: "wan", imageLevel: "medium", thinkingLevel: "paragraph",
      thinking: { mode, minBytes, maxBytes, maxLines, idleMs, maxHoldMs },
      text: { … }, tool: { … }, imageRetention: "server" }
s→c { type: "data-reduction", id, ok: true, enabled, streamMode, kinds: { thinking, text, tool } }
```

- A socket that never opts in receives live frames. An unknown mode falls back to `off`, never to stronger reduction. Unknown kinds use the thinking policy.
- Each streaming block has one gate per kind: `thinking`, `text`, or `tool`. Gates reset at `message_start` and are dropped at `message_end`, `turn_end`, or `agent_end`.
- `truncateStreamSnapshot()` produces a snapshot containing only text delivered so far, not a delta. Tool-call parts stay visible. `off` forwards every delta; `end` holds until the block ends. `message_end` always supplies full history.
- `tool_execution_update` is limited to one update per `idleMs` and suppressed in `end` mode. Tool results, `message_end`, runtime, retry, and version frames pass unchanged.
- A failed or aborted turn flushes held content before the failure frame. Runtime frames and pings continue while text is held. Steering stays available and flushes buffered text before the queued follow-up is injected.
- Every gate emits on its own `maxBytes` cap, between 256 B and 8 KB by kind. `maxHoldMs` bounds visibility latency. Reduction does not change persisted history, `haveTo`, or sparse attach semantics. Media egress is handled separately.

| Tuning point | Value or rule |
|---|---|
| Agent WSS deflate threshold | 1,024 B |
| Coalescing floors | Thinking and tool policies target the deflate threshold where appropriate. Answer text uses a 128 B floor to favor latency. |
| `firstBytes` | 64 B thinking, 32 B answer, 512 B tool. The first chunk is released promptly. |
| LAN thinking | 256 B floor, 0.8 s idle |
| Metered thinking | 1 KB floor, 2.5 s idle, 4 s visibility ceiling |

- Diagnose with `PORT=8899 PI_WEB_DATA_REDUCTION_DEBUG=1 npm start`. Debug lines report modes, forwarded and dropped bytes, and flushes per block.
- Benchmark: `npm run bench:data` (`ws-diag/data-reduction.bench.mjs`). It reports image and resize budgets, stream latency and bytes, and tool-output reduction.
- Tests: `tests/stream-reduce.test.mjs`, `tests/stream-reduce.e2e.mjs`.

## Image retention

- `imageRetention` can travel in `setDataReduction` but is independent of stream reduction. `server` is the default. It writes encoded blobs under `data/media/<hash[0..1]>/<hash>`. `browser` keeps blobs only in the server's in-memory LRU. After a restart, missing blobs must be re-uploaded; the hub sends a `type:"note"` asking the user to re-attach the affected images.
- `agent-hub.mjs`: `setMediaRetention(sessionId, socketId, mode)` records each attached requester's preference for that session. `server.mjs` identifies the socket with `socketId(ws)` and calls `clearMediaRetention()` on close.
- `browser` wins while any attached requester asks for it. The last explicit session choice remains on the entry after disconnect. Without a session preference, the process default set by `setMediaPersist()` applies.
- The upload route honors per-request `x-pi-media-retention`.
- `_writeSession()` saves image references as `{type:"image", mimeType, hash, bytes}`, not base64. `_ensureEntry()` uses `hydrateImages()` to restore base64 for the model when the blob is available. The blob store honors retention independently of the transcript.
- Tests: `tests/media-egress.e2e.mjs`, `tests/hub-hydration.test.mjs`.

## Subagents and peers

- `agent-hub.mjs`: `spawnPeer()` creates a normal child session with its own role prompt and transcript. Metadata includes `kind:"peer"`, `parentSession`, and `peerRole`; ordinary sessions use `kind:"user"`.
- Peers use the existing attach, `/range`, caching, versions, compaction, media, retry, and abort paths. The default `GET /api/sessions` and sync list exclude them; `?kind=all` includes them in the REST list.
- See [architecture.md](architecture.md) for the peer module map.

### Roles, isolation, and lifecycle

- `lib/peer-roles.mjs`: `toolsForRole()` can only narrow the available tools. `acceptanceRole: read-only` excludes write, edit, bash, and other mutating tools. No peer receives `subagent`.
- `peer-tools.mjs`: `toolsForSession()` applies the session's role. Roles come from `.pi/agents/<role>.md`; workspace files override global files and are cached by mtime. Invalid files are reported without aborting startup.
- Role frontmatter supports `name`, `description`, `tools`, `acceptanceRole`, `thinking`, `model`, and `systemPromptMode`. Shipped roles are `reviewer`, `oracle`, `scout`, `worker`, and `delegate`. `/api/peer/roles` returns name, description, acceptance role, effective tool count, model, and source.
- `peer-tools.mjs`: `subagent.execute()` awaits `peers.wait(id)` without holding a hub lock across the child run. `peer-supervisor.mjs` manages child promises, the heartbeat, and the abort tree. A cancellation verdict takes precedence over a successful runner result.
- `lib/peer-lifecycle.mjs`: `peerStatusOf()` derives status from journal and live agents. `checkPeerBudget()` rejects excess work before constructing an agent. `PI_WEB_PEERS=off` removes the tool; `PI_WEB_TOOLS` remains the outer tool allowlist.

| Budget | Limit |
|---|---|
| Delegation depth | 1; peers cannot spawn peers |
| Concurrent peers | 3 per parent, 6 globally |
| Lifetime spawns | 24 per parent session, journaled across restarts |
| Wall time | 10 minutes per peer before any extension |
| Work | 40 turns or 200,000 tokens per peer |

- Exceeding a budget yields a terminal error result, not a pending run.
- `spawnPeer()` records `peer_started` in the parent's `metadata.peers` before running the child, including the child session ID as soon as available. `closePeerJournal()` records `peer_ended`. The journal preserves status, transcript lookup, and retry across restarts.
- On load, `_reconcilePeers()` closes unterminated entries as `aborted`. It adds a tool result only if the parent's unanswered `subagent` call still exists. If `normalizeRestoredMessages()` already removed that dangling call, only the journal needs reconciliation.

### Tool contract

- `subagent` actions: `run`, `list`, `status`, `stop`, `extend`, `steer`, and `retry`. Arguments include `role`, `task`, `peerId`, `text`, `all`, and an optional `model`.
- `run` waits for completion and polls the peer view to emit progress through `onUpdate`. The parent gets the child's final text in the result, not its transcript.
- The result schema in `lib/peer-lifecycle.mjs` is `{status, peerId, sessionId, role, model, usage, error, summary, truncated}`. Only `summary` has the UTF-8-safe 32 KB cap. Usage is derived from child messages, not counted from repeated lifecycle events.
- Use `peerId` for control operations and associated transcript lookup.

### Peer status and control

REST paths below are relative to `/api/agent/session/:id`.

| Verb | WebSocket | REST | Tool action |
|---|---|---|---|
| Snapshot | `{type:"peers"}` → `{peers, budget}`; also sent after attach state | `GET /peers` | `status` |
| Stop / stop-all | `{type:"peer", action:"stop"\|"stop-all", peerId}` | `POST /peers/:peerId/stop` | `stop`, optionally `all:true` |
| Extend | `{type:"peer", action:"extend", peerId}` | `POST /peers/:peerId/extend` | `extend` |
| Steer | `{type:"peer", action:"steer", peerId, text}` | `POST /peers/:peerId/steer` | `steer` |
| Retry | `{type:"peer", action:"retry", peerId}` | `POST /peers/:peerId/retry` | `retry` |

- `controlPeer()` restricts mutations to the parent session. A peer's own socket is observe-only. Unknown peers and attempts to stop completed peers return explicit refusals.
- Control reuses the hub's abort, steer, and retry operations. An extension adds 10 minutes to the same live peer. The supervisor warns 60 s before the deadline; the deadline still applies if nobody responds.
- `peer-result` and `peers` replies report the resulting state. The parent's socket receives `{type:"peer", peer}` deltas at most once per 250 ms, except terminal changes are always sent.
- Tests: `tests/peer-roles.test.mjs`, `tests/peer-lifecycle.test.mjs`, `tests/peer-supervisor.test.mjs`, `tests/subagent.test.mjs`, `tests/subagent-server.e2e.mjs`.

## Logging and graceful shutdown

### Logs and instance records

- `server.mjs` wraps `console.log`, `console.warn`, and `console.error`. Each call keeps normal console output and appends to `<data>/logs/server-YYYYMMDD.log`. Override the directory with `PI_WEB_LOG_DIR`.
- Records use `<ISO ts> [info|warn|error] <formatted args>`. `util.inspect` uses depth 4; continuation lines are indented. The fd stays open until day rollover. Writes are synchronous. WS and LLM stream payloads do not go through the logger.
- `logBootMarker()` appends the boot identity. Boot output includes the live PID, daily log path, and stop commands. The session worker's console is not patched.
- After listening, `lib/server-info.mjs` atomically publishes `<data>/server-<port>.json` with `kind`, `version`, `pid`, `port`, `bootId`, `startedAt`, `execPath`, `script`, and `cwd`.

### Stop CLI

- `npm run stop` runs `stop.mjs`. It reads the data-directory credential and calls `POST /api/server/shutdown`. `--port` and `--data-dir` select an instance.
- The shutdown route uses the auth rules in [Endpoints](#endpoints). A complete `202` response carries `{accepted, pid, bootId}`. The handler schedules cleanup on the response's `finish` or `close` event, so closing the listener cannot cut off an in-progress acknowledgment.
- `npm run stop -- --force` tries graceful HTTP first. The verified force-kill procedure is Windows-only; use graceful HTTP or a shutdown signal on other platforms.
- On Windows, the fallback checks the per-port record and live process after HTTP failure or timeout. It verifies the Node executable, `server.mjs` command line, creation time within five minutes, and live boot ID when available. It refuses malformed, wrong-port, stale, or wrong-process records.
- The fallback invokes absolute System32 `taskkill.exe` with `['/PID', pid, '/T', '/F']` and `shell:false`. It never kills by image name or port alone.

### Graceful sequence

`server.mjs`: `shutdown(reason)` shares one idempotent promise across HTTP shutdown, `SIGINT`, `SIGTERM`, `SIGBREAK`, and stdin close when `PI_WEB_EXIT_ON_STDIN_CLOSE=1`. Duplicate triggers log and join. `PI_WEB_SHUTDOWN_TIMEOUT_MS` defaults to 15,000 ms and clamps to 1–120 s. It covers the entire cleanup, including worker termination. The watchdog logs the active stage and exits `1` on timeout.

1. Close the listener and all connections. Log elapsed time.
2. Call `terminalHub.closeAll()` to kill shell trees and close terminal clients and WSS. Log the live count.
3. Call `agentHub.shutdown()` to abort active runs and persist every hub session immediately.
4. Drain `storePending` for up to five seconds. Await `sessionWorker.terminate()` and log completion.
5. Remove the instance record only if its PID and boot ID still match. Log `PID record removed` when removed, then `complete in <ms>ms — bye`. Exit `0`.

Tests: `tests/shutdown.test.mjs` covers stdin-close opt-in, real terminal and store cleanup, and JSONL durability. `tests/server-stop.test.mjs` covers HTTP method, token and Origin checks, the full acknowledgment, stage logs, record cleanup, graceful CLI stop, verified force-stop, and refusal of invalid process records.
