# server.mjs — Server internals

> Updated 2026-12-12 · See also: [architecture.md](architecture.md) (module map, trust model) ·
[client.md](client.md) (browser caller) · [terminal.md](terminal.md) (terminal WS security)

Covers `server.mjs`, `agent-hub.mjs`, `session-worker.mjs`, `session-id.mjs`.
See [architecture.md](architecture.md) for the module map and trust-boundary summary.

## Configuration & `.env`

Precedence: exported shell env > `PI_WEB_ENV_FILE` > `.env` next to `server.mjs`/the executable > `.env` in the launch directory > built-in defaults (a tiny built-in loader runs before config is read; existing env wins). The loader accepts UTF-8 with/without BOM and UTF-16LE/BE, plus optional `export KEY=value` lines, and the boot log names the selected file. The app runs with **no** env vars set. `.env.example` documents every knob. `PI_DIR` defaults to `~/.pi` on every platform, and a configured `PI_WS` is created if it does not exist yet. The GUI passes its per-user `.env` through `PI_WEB_ENV_FILE`, falling back to one beside the desktop executable; its own directory/terminal values are only defaults when the file does not set them.

## Auth (`tokenMatches`, `authorized`, `isLoopback`)

- `AUTH_TOKEN`: env `PI_WEB_TOKEN` → else `data/auth-token.txt` → else generate
  `crypto.randomBytes(24).toString("base64url")` and persist (file mode = platform default — no chmod
  anywhere in server.mjs; the boot log prints only the file PATH, never the token).
- `requestToken()`: header `x-pi-web-token`, OR `?token=` **only for `/ws/*`** (2026-10-23).
  The query form exists for WebSocket (WS cannot set custom headers); on plain HTTP it is
  REFUSED — query tokens leak via Referer, history and reverse-proxy logs, and WS has no CORS,
  so a foreign page could otherwise dial `ws://host/ws/…?token=…` if the URL ever escaped. Use the
  The token is a Settings credential (`localStorage pi.webToken`) — it is never read from the URL,
  and no share-link path exists (2026-10-23, grok review: a URL token hands out full control).
- `tokenMatches()`: length check + `crypto.timingSafeEqual` (timing-safe).
- `authorized()`: a loopback peer is trusted ONLY when it addresses us by a LOCAL name
  (`isLocalHost()`: localhost / `os.hostname()` / interface IPs) — a local reverse proxy makes the
  peer loopback while serving a public Host, and that path must present the token; every other peer
  needs the token. Loopback = remoteAddress `127.0.0.1` / `::1` / `::ffff:127.0.0.1` (socket peer
  ONLY — `X-Forwarded-For` is never consulted). The gate MODE never changes this rule.
- **Browser-origin gate (2026-10-21 r2; retuned 2026-10-23 after the grok PR review)**:
  `ALLOWED_HOSTS` holds EXACT `host:port` entries: localhost, 127.0.0.1, `[::1]`, `os.hostname()`,
  ALL non-internal interfaces (IPv4 + bracketed IPv6, zone ids stripped) at the app port, plus
  `PI_WEB_TERM_ORIGIN` extras (scheme stripped, bare IPv6 bracket-wrapped, portless → app port).
  `LOCAL_NAMES` (`hostName()`: lowercase, trailing FQDN dot stripped, port stripped, IPv6 bracketed)
  is the subset that means "this machine" and is used ONLY by `isLocalHost()` for the token
  exemption — never for matching. `browserOriginAllowed(req)` requires the `Host` header AND the
  `Origin` header (when present) to match, and the match is EXACT: a missing Origin port means the
  SCHEME DEFAULT (http→80, https→443), and a portless `Host` is tried as the app port plus 80/443
  (`hostCandidates()`), so a TLS proxy works by listing its public form (`name:443`) while
  `Origin: http://localhost:3000` from another local app stays rejected — "ignore the port" would
  have accepted it (that was the first attempt; the review caught it). A malformed Origin (`null`)
  fails CLOSED, and there is no suffix/`includes` matching (`localhost.evil.com` is rejected).
  The terminal hub receives the SAME rule as a predicate (`originAllowed`), so the two cannot drift.
  **Strictness — `PI_WEB_ORIGIN_GATE`** (`auto` default | `strict` | `off`, applied by the
  `originGateApplies()` predicate): `auto` gates **loopback peers only**, because loopback is the one
  trust path that skips the token — a rebinding page (served from `evil.com:PORT`, DNS flipped to
  127.0.0.1) still arrives as loopback and is still rejected, while a remote peer that presents the
  token may use ANY hostname (this is what makes a DDNS/domain work with zero config; before
  2026-10-23 every custom name needed `PI_WEB_TERM_ORIGIN` and a TLS proxy could never work).
  `strict` restores the old every-peer behaviour; `off` disables the gate entirely and logs a loud
  WARNING at boot (plus a second warning when `HOST` is a wildcard) — a rebinding page can then read
  `/api/sessions` with no token. Applied by middleware to **every `/api/*` route except `/api/health`**
  (r2: the original prefix list left `/api/agent/session/:id` — which returns message BODIES —
  un-gated) and at upgrade to `/ws/sync` + `/ws/agent` (a missing Origin = non-browser client →
  token gate only). `headerHostAllowed` still normalizes FQDN trailing dots and portless Hosts.
  Rationale: loopback trust is not a browser boundary.
- **Always-token routes** (loopback is NOT enough, any gate mode): `POST /api/exec/tool`,
  `GET /api/pi/keys` (+`POST /api/pi/key`), `/api/ws/file*` (workspace reads), token read/rotate.
  The allowlist is not a local-attacker control — a local process just sends `Host: 127.0.0.1`.
- **Client surfacing (`src/server-auth.ts`)**: the fetch patch attaches the token and now reports
  `401`/`403` to the shell (banner in `main.tsx`): `no-token`, `bad-token`, `host-blocked`
  (shows the server's own error string) or `offline` — a blocked host used to look like an empty
  session list.
- Middleware (first `app.use`): 401 for any `/api/*` except `/api/health` when not authorized; logs
  every `/api/*` request (errors to console.error always, successes only in debug).

## Endpoints (all JSON unless noted)

| Route | Auth | Notes |
|---|---|---|
| `GET /api/health` | none | `{ok, bootId, buildId, piDir}` — buildId parsed from the hashed bundle filename |
| `GET /api/version` | blanket | same ids |
| `GET /api/pi/config` | blanket | REBUILDS the provider catalog (`lib/pi-catalog.mjs` — see below) → providers with models (`origin`, `keyless`) + defaults |
| `GET /api/pi/system` | blanket | system-prompt resolution (below) |
| `GET /api/pi/keys` | **always token** (2026-10-21) | **returns ALL resolved provider keys** (auth.json + models.json + keyless placeholders) — strongest secrets oracle; no client call path uses it |
| `POST /api/pi/key` | blanket + env-TOKEN check | `{provider}` → `{provider, key, keyless?}`; **404 only when nothing resolves** — a models.json provider that needs no credential answers `{key:"none", keyless:true}` so the browser never prompts for one |
| `POST /api/pi/key-set` | **always token** (2026-12-06) | `{provider, key}` → atomic write to `.pi/auth.json` (mode 0600, tmp+rename), `refreshModelsStore()` + provider `/models` discovery. Makes a Settings-typed key visible in the picker. Key is never logged/echoed; provider name validated (`[A-Za-z0-9._-]`), key ≤4096 chars |
| `POST /api/pi/key-remove` | **always token** (2026-12-06) | `{provider}` → removes the auth.json entry (other entries preserved), catalog refresh; idempotent `removed:false` when absent. A models.json entry for the provider still stands |
| `GET /api/sessions` | blanket | worker `list` (metadata only), 1s-cached (`listCached`) |
| `POST /api/sessions` | blanket | returns a fresh `crypto.randomUUID()` (creates nothing) |
| `GET /api/exec/tools` | blanket (+env-TOKEN if set) | tool defs minus `execute`; `stream:true` for bash |
| `POST /api/exec/tool` | **always token** | exec bridge (below) |
| `GET /api/ws/files?path=` | blanket | directory listing (picker) |
| `GET /api/ws/file?path=` | **always token** | file content: image → base64, text → NUL-sniff, 8MB cap |
| `GET /api/debug/state` | blanket + same-origin Origin check | boot/build ids, counters, `execAudit` tail (20) |
| `ANY /api/proxy` + `/api/proxy/*` | blanket | LLM CORS proxy (below) |
| `GET /` | none | injected index.html (manifest-fitted hashed asset names, no-cache) |
| `GET *` | none | static catch-all (below) |
| `WS /ws/sync`, `WS /ws/agent` | token for non-loopback at upgrade | hubs below |
| `WS /ws/terminal` | token for non-loopback + hub Origin allowlist | see [terminal.md](terminal.md) |
| `POST /api/agent/*`, `GET /api/agent/session/:id`, `GET /api/agent/events` (SSE) | blanket | server-side agent path |
| `GET /api/agent/session/:id/search?q=&limit=&afterSeq=` | blanket | **whole-session find** (below): scans the array `/range` serves from, JSON, seq-keyed hits |
| `GET /api/ws/search?q=&dir=&perFile=&limit=` | **always token** | **workspace find** (below): `spawn(rg, argv)`, `--json`, .gitignore honored, capped + killed on disconnect |

## Find: whole-session search + workspace search (2026-10-28)

**User request:** *“Add find function for chat/file viewer … find should be done whole target chat/session in
server. search result ui shows each searched text with one or two line of chat”* (plus Ctrl/Cmd+F opens the
chat find bar).

### `GET /api/agent/session/:id/search` (`lib/session-search.mjs`)

Why server-side: the browser holds only a tail-first WINDOW plus the display gate, so an in-page find would
silently miss most of a large conversation. The scan runs over the **same message array `/range` serves
from** — the hub's live transcript when the session is attached (`agentHub.getRange(id, {})`), the
session-worker JSONL mirror when it is cold — so every hit's `seq` is directly usable by `/range` for the
jump. Response: `{q, source: 'live'|'jsonl', rewriteSeq, messageCount, scanned, truncated, hits[]}` where a
hit is `{seq, role, turn, turnStartSeq, turnEndSeq, summary?, snippet, matchStart, matchLen}`.

- **Scope (v1, deliberate):** `user` + `assistant` TEXT parts. Tool results / thinking blocks are the bulk
  of a session's bytes, they drown the hit list, and a jump into a 1MB tool dump is not a useful target.
- Case-insensitive substring (no regex), whitespace collapsed ONCE before matching so the snippet offsets
  stay valid; **≤3 hits per message** (a paste cannot flood the list), `limit` ≤200, `truncated` reported.
- `rewriteSeq` is the HUB generation the list is as-of (`null` for a mirror read) — the client uses it to
  mark the list stale after an edit/retry/restore/compact. Appends never invalidate (they land at the end).
- Tests: `npm run test:search` (25 checks: roles, per-message cap, snippet offsets, truncation, malformed
  messages, unicode).

### `GET /api/ws/search` (`lib/rg-json.mjs`)

`spawn(rgBin(), rgArgs(q))` at the requested dir (`assertInsideRoots` + the dot-segment gate, same as
`/api/ws/files`), **argv only** — a user query must never reach a shell (`POST /api/exec/tool` + `bash rg`
was rejected for exactly that reason, plus Windows quoting and `--vimgrep` being unparseable on `C:\…`).
`--json -F -i`, `.gitignore` honored, `--glob !.git`, `--max-count 20` per file, 400 matches / 5s wall
clock / 4MB output caps, and the child is killed on client disconnect (`c.req.raw.signal`). rg exit 1
(“nothing found”) is a RESULT, not an error. Hit paths are returned **workspace-relative** (rg reports them
relative to its cwd) so the client can open them directly. `rg` is looked up in `PI_WEB_RG` →
`<PI_DIR>/bin/rg.exe` → PATH; a missing rg answers with a plain “ripgrep is not available” error.
Tests: `npm run test:rgjson` (17 checks incl. the real CRLF/Windows-path sample).

## Provider catalog (`lib/pi-catalog.mjs`, 2026-10-27)

**User reports this fixes:** *“model selector should show user added provider's model”* and *“let
openai compatible api/provider accept apiKey none”*.

One pure module builds `piModelsStore` (= `name -> {name, baseUrl, api, models, apiKey, keyless,
origin}`) from four sources; it feeds BOTH the picker (`clientProviders()` → `/api/pi/config`) and the
hub (`_getModel` walks `.models`) and is rebuilt by `refreshModelsStore()` on every `/api/pi/config`,
so **editing `.pi/models.json` lands in the picker without a server restart** (the refresh builds a new
map and swaps it into the hub in ONE assignment — `hubRef.modelsStore = next` — so a run that resolves
its model mid-refresh never sees a half-built catalog).

| Source | Role |
|---|---|
| pi-ai builtin catalog (`getBuiltinModels`) | metadata baseline for every provider the user touches |
| `.pi/models-store.json` | pi's own discovery CACHE (wins per model id) |
| **`.pi/models.json`** | the user's file (`{providers:{name:{baseUrl,api,apiKey,models,modelOverrides}}}`) — the documented way to add a compatible endpoint; wins per model id, adds providers. A model's `api` defaults to the provider's `api` (repeat nothing per model); `cost` is optional and defaults to zeros (pi-ai's cost calculator dereferences `model.cost.tiers`, so a model with no cost used to crash with "Cannot read properties of undefined (reading 'tiers')") |
| `.pi/auth.json` | providers the user merely logged into (catalog models fill in) |

- **Google without the GenAI SDK (2026-12-06)**: unless `models.json` explicitly sets another `api`,
  google models are normalized to `api: "openai-completions"` + `baseUrl:
  "https://generativelanguage.googleapis.com/v1beta/openai"`. This is Google's documented OpenAI
  compatibility endpoint (`aistudio.google.com/docs/openai`), so pi-ai's existing OpenAI client handles
  auth/streaming/retries and the intentional CJS `@google/genai` stub is never constructed. An explicit
  native `api: "google-generative-ai"` and custom `baseUrl` are preserved. `compat.supportsStore` is forced
  **false** because this endpoint rejects pi-ai's optional `store` field with 400 `Unknown name "store"`.
  Tests: `npm run test:catalog` §B4 + `npm run test:pikeys`; a minimal live `streamSimple()` call with
  `gemini-3.5-flash-lite` returned `OK` (2026-12-06). Note: Google separately returns 404 for
  `gemini-2.5-flash` (no longer available to new users) — choose a currently available model instead.
- **Gemini tool calls (2026-12-06)**: `lib/google-generative.mjs` routes tool turns through native
  `generateContent?key=…` instead of OpenAI compatibility. It preserves `thoughtSignature` on every
  functionCall part and its matching functionResponse (native id lives inside `functionCall`). Plain
  chat still uses the lighter OpenAI path. A live two-turn `get_time` loop returned a signature and
  completed successfully. Picker output also deduplicates model ids/display names across catalog
  sources while the hub retains aliases for resolution. `canonicalModelId()` strips the discovery
  `models/` prefix (so `models/gemini-x` and `gemini-x` merge); the native URL builder strips it again
  defensively, preventing `GenerateContentRequest.model: unexpected model name format`. Legacy
  unsigned tool calls (created before the adapter or transferred from another provider) use
  Google's documented `skip_thought_signature_validator` fallback instead of hard-failing;
  real signatures are still preserved whenever present. Tests: `npm run test:google`,
  `npm run test:catalog`; live `models/gemini-3.5-flash-lite` and an unsigned `default_api:exa_search`
  follow-up both succeeded.
- **Blocked providers (2026-12-06)**: `PI_WEB_BLOCKED_PROVIDERS` (default `github-copilot`, `none` to disable)
  removes a provider from the catalog entirely — picker AND hub map. github-copilot's `models-store.json`
  cache entry carries model ids that collide with other providers (e.g. `gemini-3.8-flash`,
  `gemini-4-argon` also exist under google), and it needs billing — resolving such an id to it produced
  `No API key for provider: github-copilot`. `AgentHub._getModel(id, provider?)` additionally prefers an
  explicit provider, then the provider that actually has a key, so colliding ids resolve to the usable one;
  the client sends `provider` with `set-model` (`proxy-agent.setModel(modelId, provider)`). Tests: `npm run test:catalog` §B.

- **Per model id, never per provider list**: a user entry replaces the same id; the store's other models
  survive. A provider whose models are empty everywhere is dropped (it was the “provider with an empty
  list” bug — e.g. a store entry for `google` with zero cached models, which now shows the 24 builtin
  ones). Provider `baseUrl` is pushed down onto models that lack one (pi does the same).
- **Thinking effort metadata is preserved end to end**: `thinkingLevelMap` reaches the picker and hub.
  `lib/thinking-levels.mjs` filters `null` entries, keeps omitted `off`…`high` defaults, and makes
  `xhigh`/`max` opt-in. No map keeps the web UI's existing six choices (`off`…`xhigh`). Session restore,
  model changes and `setThinkingLevel()` clamp to a supported effort instead of leaving an invalid one.
- **Sticky titles cross the WS boundary**: cold hydration passes mirror `title`, and attach/getState
  include it independently of the tail window. Legacy mirrors without one derive once from the FULL
  initial transcript; compaction keeps that title instead of using a visible turn or summary heading.
- **`models.json` is parsed TOLERANTLY** (`readJsonTolerant`): `//` + `/* */` comments and trailing
  commas are stripped before a second parse attempt (a real hand-edited file had both; a hard failure
  would take the whole catalog down). A warning names the file, but is emitted **once per changed
  invalid version**, not on every `/api/pi/config` request or 30-minute discovery refresh. Hard parse
  errors are deduped the same way; a successful strict JSON parse rearms diagnostics for a later
  regression (`tests/tolerant-json-log.test.mjs`).
- **Credentials**: `auth.json` > `models.json` `apiKey` (literal, or `$NAME`/`${NAME}` env
  interpolation) > keyless placeholder. `apiKey: "none"` / `""` / `"null"` / an **absent** key on a
  models.json provider = *this endpoint needs no credential*: `resolvedKeys()` returns the placeholder
  `none`, which reaches the wire as `Authorization: Bearer none` — the local llama.cpp / vLLM / Ollama /
  header-auth-proxy case. pi-ai's `getClientApiKey` throws `No API key for provider: X` on an empty key,
  which is exactly what made such a provider unusable (`tests/pi-catalog-keyless.e2e.mjs` pins both the
  working path and the contrast).
- **A provider NOT declared in models.json never gets the placeholder** and a `!command` key is never
  treated as keyless — a missing real credential must stay a loud `No API key for provider` instead of a
  silent anonymous request.
- **Never leaked**: `clientProviders()` strips `apiKey`/`api_key` from every model record and never
  serializes the provider-level key (server-side only). Tests: `npm run test:catalog`, `npm run test:keyless`.
- **PROVIDER MODEL DISCOVERY** (`lib/provider-models.mjs`, user request 2026-10-28: *“show other model with
  user selected provider … you could get it when server is started”*): at boot (and every 30 min, fire and
  forget) every usable provider with a baseUrl is asked `GET {baseUrl}/models` with its own key — the
  OpenAI-compatible shape every endpoint (NIM, Ollama, vLLM, LM Studio, OpenRouter) serves. The ids are
  merged into that provider's list: an id the user already wrote is left untouched, a new one inherits the
  provider's `api`/`baseUrl` (template = the first existing model, headers included) with `reasoning: false`
  and `discovered: true`. Discovered ids are kept in a module-level map, so a `refreshModelsStore()` (every
  `/api/pi/config`) re-applies them instead of dropping them, and both the picker and the hub see them.
  `updateDiscoveredModels()` keeps a CUMULATIVE last-known-good set: successful lists union old + new ids;
  HTTP errors/timeouts/empty lists preserve the prior ids with `stale:true` instead of erasing them. A baseUrl
  or credential change starts a fresh set, preventing cross-account leakage. Boot/timer runs cannot overlap.
  `/api/pi/config` reports `{provider,found,live,added,at,checkedAt,stale,error}` (`found` = cumulative known,
  `live` = latest response, `at` = last good, `checkedAt` = last attempt) and never includes the source key.
  The refresh interval defaults to 30 min (`PI_WEB_MODEL_DISCOVERY_MS` overrides it for tests/custom setups).
  The picker labels the group `· +N from provider` and each new row `new`; `maxAdd: 300` bounds each catalog
  merge. Tests: `npm run test:provmodels` (pure update/merge rules) and `npm run test:discovery` (real server
  loop through full → 500 → shorter → empty responses).

## System-prompt resolution (`/api/pi/system`)

Mirrors pi's resource loader: `projectNeedsTrust()` (`.pi` symlink or any of settings.json/mcp.json/
extensions/skills/prompts/themes/SYSTEM.md/APPEND_SYSTEM.md present) gates project files;
`isProjectTrusted()` walks UP from the project dir through `.pi/trust.json` entries (fail-closed on
unreadable). Precedence lives in ONE place — `lib/system-prompt.mjs`, used by both the hub and
`/api/pi/system` — so the two cannot drift: `WEB_SYSTEM.md` (agent dir; web-UI-only filename, no trust
gate) > project `.pi/SYSTEM.md` (trusted) > global `agentDir/SYSTEM.md`. **`APPEND_SYSTEM.md` is NOT
read by the web path** (2026-10-25): it is pi's file, the two paths should not overlap, and the
operator's standing instructions were merged into `.pi/WEB_SYSTEM.md` so the web prompt is one
self-contained file. `/api/pi/system` therefore lists only the prompt-file candidates above, and
`effective.text` carries the resolved prompt verbatim (the client uses it instead of re-deriving).
**When no prompt file exists at all** the resolver returns a prompt COMPOSED IN CODE (pi-style tagged
sections: `preamble`/`tools`/`rules`/`docs`/`cwd`) instead of `undefined` — before 2026-10-25 a
deployment with a missing `pi_dir` ran the agent with no system prompt at all (pi-agent-core has no
built-in preamble, and the hub only passes `systemPrompt` when it is truthy). `/api/pi/system` reports
which case applies via `effective.source` (`file` | `builtin`). Test: `npm run test:sysprompt`. The server
computes `wins` flags so the client cannot drift. Content cap 1MB/file. `projectDir` = `PI_WS` or the
parent of `PI_DIR` (assumes `.pi` is a direct child of the workspace root — worktrees need `PI_WS`).

## Extension loader (`loadPiExtensions`)

Stages `AGENT_DIR/extensions/*.{ts,js}` into `data/ext-loader/extensions/` with a generated
`node_modules/@earendil-works/pi-coding-agent` shim (package.json + `index.mjs` exporting
`defineTool = t => t`), then dynamic-imports each. Bun packages also ship `runtime/node_modules`;
`stageRuntimeModules()` links the packaged resolver tree into the stage (junction on Windows, dir
symlink elsewhere, copy fallback). The default tree is a self-contained fake `pi-ai` package with
`Type` bundled by esbuild, so there is no separate `typebox` directory. That is all current extensions
import, so OpenAI and the full pi runtime stay inside the server bundle. Override the resolver root
with `PI_WEB_RUNTIME_MODULES` when an extension needs a fuller API (the GUI points it at its packaged
runtime). `mod.default(pi)` receives a Proxy: real props (`registerTool` collects into
`extensionTools` with `_from`, `cwd`, `agentDir`); any other `pi.*` access returns a loud no-op function
(`console.warn` per call, never silent). Failures are collected in `extensionErrors` (surfaced by
`/api/exec/tools`). `loadPiExtensions()` is fired async during boot — an early `/api/exec/tools` call
can race it and list no extension tools. Extension code is trusted by definition — same as the pi TUI
loading it; the token is the trust boundary.

## Builtin tools (`builtinTools`)

Common helpers:

- `normalizePathArg()`: strips wrapping quotes/backticks (incl. curly), expands `~`, rewrites Git Bash
  `/c/...` → `C:/...`, collapses over-escaped backslashes.
- `assertInsideRoots(p, {mustExist})`: normalize → resolve (relative anchors to WORKSPACE_DIR) → walk
  UP to the nearest **existing** ancestor, `realpathSync` it, require `rp === root || startsWith(root +
  sep)` for any root in {WORKSPACE_DIR, AGENT_DIR} realpathed → returns the resolved path. Symlinks and
  `..` escapes fail closed. (TOCTOU window exists between check and use; files are small.)
- `withFileMutationQueue(filePath, fn)`: per-file (realpath key) FIFO promise chain; a global
  `mutationRegistration` chain serializes queue registration. Different files run in parallel.
- `truncateTail(text, maxLines, maxBytes)`: keeps the LAST N lines within N bytes; on truncation spills
  the FULL text to `os.tmpdir()/pi-web-bash-*.log` and returns a note with the path.

**read_file**: 2MB cap, 1-based `offset`, `limit` clamped 1..2000 (default 400), `N| ` line prefixes,
"(more lines; use offset)" hint. **Refuses image files** (extension-sniffed PNG/JPEG/GIF/WebP/BMP):
reading an 800KB photo as text turns base64 into ~120k tokens; it errors with a pointer to read_img.

**read_img** (2026-12-12): the correct way to view an image. Downscales so the longest edge ≤ `maxEdge`
(default **1568**, override with **`PI_WEB_READ_IMG_MAX_EDGE`**) via `@silvia-odwyer/photon-node` — the
same WASM decoder pi-coding-agent bundles into its binary (Lanczos3). Handles JPEG/PNG/WebP/GIF identically
on Windows/macOS/Linux/CI; lazy-imported so a broken install degrades to the pure-JS PNG codec (
`zlib`-only decode → box-resize → re-encode). No Python, no OS tools. Returns a REAL image content block
(JPEG q80, or PNG for PNGs) plus a one-line note ("2000x1200 → 1568x941, `photon-wasm`, ~1968 tokens").
`maxEdge`/`quality` args; **turn resizing off with `PI_WEB_READ_IMG=0`** (or `resize:false` per call) — bytes
then ship untouched (cheaper call, NOT cheaper tokens). Header-only dimension sniffing
(PNG/JPEG/GIF/WebP/BMP) needs no decode. pi-ai itself only carries the *schema* for image resize
(`model-schema.js` `ModelImageInputLimits`) — nothing in the agent chain decodes/resizes, which is why this
tool does it server-side. ~120k → ~2k tokens. Test: `npm run test:read-img`.

**write_file**: 2MB content cap, `createDirs` opt-in mkdir -p, ENOENT → actionable retry hint; runs
inside the mutation queue.

**edit** (port of pi's edit + hardening):
1. Argument repair (**hardened 2026-10-21 — recovers the maintainer's own live failures**): accepts
   `edits` as a JSON string (single- AND double-encoded `{"edits":...}` wrappers), a single object, or
   the legacy flat `{oldText,newText}` on params; `edits[i]` may be a JSON string (parsed) or a bare
   old-text string (treated as a deletion); numeric/boolean entries coerced; `path` recovered from
   top-level `file|file_path|filePath` aliases, an object `{path}`, or `edits[].path` (rejects entries
   carrying DIFFERENT paths); strips stray keys; alias normalization `old_string/new_string` etc.
   Every recovery is reported as `Repaired malformed call:` notes in the result; empty/missing
   `oldText` fails EARLY with actionable guidance (prepend pattern / use write_file).
2. `assertInsideRoots(mustExist)` + 10MB cap; read → BOM strip → CRLF detect → normalize to LF.
3. Candidate match FORMS (each must still be unique + non-overlapping): as-is → line-number-prefixes
   stripped (`N| ` / `N: `) → backslashes collapsed → both. Fuzzy match normalizes NFKC, trailing
   whitespace, curly quotes/dashes/nbsp; when fuzzy matched, unchanged lines are preserved verbatim from
   the original (`applyReplacementsPreservingUnchangedLines` groups replacements by line ranges).
4. LINE-FUZZY fallback: per-line trimmed comparison, sliding window, exactly ONE hit required per edit
   (ambiguous → reject with the line list), overlap check, bottom-up splice with **indent rebase**
   (file's base indent wins; relative delta of the model's newText preserved; tabs ≈ 4 spaces).
5. Failure error includes all attempt messages, whitespace-visualized first oldText line, and a
   read_file-formatted excerpt near a possible anchor.
6. Write-back restores BOM + original CRLF; `details` carries jsdiff context diff, unified patch,
   `firstChangedLine`, `matchForm`. No-op (identical content) is an error.

**attach + hydration (2026-10-24)**: `/ws/agent` `{type:"attach"}` and `AgentHub.attach()` HYDRATE first —
`attach()` awaits `_ensureEntry()` before it builds the state snapshot, so a session whose entry was
created by an earlier attach/prompt/raced store read can never ship an empty window. `entry.hydrated`
is the flag: `getSession(id, {messages})` sets it (the caller asserts the transcript), `_ensureEntry()`
sets it after a successful store load, and a store miss sets it WITHOUT retrying per call. Hydration only
fills an entry that has no non-system messages — a live transcript is never overwritten — and a store
*error* leaves the flag false so a later call retries. Regression suite: `npm run test:hydration`.

**bash**: spawn `BASH_PATH -c <cmd>` (verified constant path; `PI_WEB_BASH_SHELL` override), cwd =
WORKSPACE_DIR, env = `getShellEnv()` (prepends PI bin dir, bash's dir — msys DLL resolution — and the
running node's dir to PATH). Two sinks per stream: RAW-BYTE spill file (≤256MB, best-effort) and a
StringDecoder ring tail (last 256KB, decoder carries multibyte across chunks). `pushPartial()` throttles
`onUpdate` snapshots to 250 ms (first byte forced; harder 100-line/16KB cap). `waitForChildProcess()`
(port of pi's): resolves on exit only after stdout/stderr end OR fall 100ms-idle (re-armed per chunk)
— a detached descendant can't hang or lose its tail; single finalize guard. Abort/timeout (per-call
`timeout` seconds, server clamp 600s) → `killProcessTree` via System32 `taskkill /F /T /PID` (PATH-
independent, detached, errors consumed). Output sanitized of C0/UTF-8-ambiguous control chars.
Non-zero exits are NOT errors (`exit <code>` + details.exitCode); spawn-fail/timeout/abort →
`isError:true` with partial output. Spill deleted when the inline tail is complete.

No `ls` builtin — bash covers listing (mirrors pi's default tool set; an unadvertised-but-registered
tool gets used without steering is the stated rationale).

**forkSession/rewriteSession** (2026-10-22, message fork/rewrite): `forkSession(id, keepCount)` clones messages[0..keepCount) into a NEW session (new uuid, `forkedFrom` lineage in the mirror header, immediate persist, self-hydrates cold sessions via the `loadMessages` store accessor) — the original is untouched; `rewriteSession(id, keepCount)` truncates in place (idle only, drops queued steering, forced persist, `broadcastState()` so every attached device resyncs via a full state frame). The client UsageBar is message-derived: forks inherit copied usage, rewrites drop removed usage — no counter migration needed. Mirror metadata now carries `version:1` + optional `forkedFrom` (pi's own session format is a v3 id/parentId TREE — session-format.md — which the linear mirror intentionally does not adopt; the UI preserves abandoned paths by forking before editing non-tail messages). WS: `{type:"fork"|"rewrite", id, keepCount}` → `{type:"forked"|"rewritten", id, …}`.

**compactSession** (2026-10-22, pi /compact parity): cut point = backwards chars/4 estimate walk to keepRecentTokens (default 20000), advanced past toolResults (call/result integrity); span starts after any previous `isCompactionSummary` message (iterative folding); `serializeConversation()` (thinking omitted, tool results ≤2000 chars + marker); summary via the injected `summarize` dep (server.mjs: throwaway Agent on the session model, thinkingLevel off, structured Goal/…/Critical Context prompt) — the summary message is a user-role message flagged `isCompactionSummary` and carries no usage (UsageBar totals drop to the kept tail). Pre-compact mirror backup via `backupMirror` → `data/tmp/precompact/. Guards: idle-only, `entry.compacting` rejects prompt/steer/fork/rewrite. `mutateEpoch` bumped (queued prompts dropped). WS `{type:"compact"}` → `{type:"compacted"}`.

**fetch**: server-side GET for web pages (2026-10-22). Same SSRF machinery as the LLM proxy:
`proxyTargetBlocked(hostname)` depth-1, `llmAgent` dispatcher (its `connect.lookup = proxyLookup`
validates EVERY resolved address, depth-2), and a manual redirect loop (≤5 hops) that re-checks
protocol + hostname per hop (redirect:"follow" would hop unvalidated). Body read capped 3MB
(streamed `for await` + cancel — hostile huge bodies never balloon memory). HTML (by content-type
or `<` sniff) → `stripBoilerplate()` from the vendored `lib/hp2.mjs` (ws/boilerplate-htmlparser2
prototype: per-domain content selectors, token-matched chrome dropping — 'SharedPageLayout' never
matches a 'share' hint — code-fence protection); JSON/text verbatim; `raw:true` skips conversion;
empty strip falls back to the raw body. Inline output = first 50KB (HEAD, not bash's TAIL — web
content reads from the top); anything larger (or a 3MB-truncated body) SPILLS to
`data/tmp/fetch/<slug>-<ts>.md` (slug = hostname+path; 7-day prune on spill) and the result text
returns the path so `rg`/`read_file` can extract sections. Non-2xx statuses are content (model
reacts), not errors; invalid URL/protocol/blocked/timeout/abort → `isError:true`. Timeout default
20s, clamp 60s, wired to the tool `signal`. Test: `tests/fetch-tool.test.mjs` (SSRF blocks
deterministic; the positive path is network-dependent, like the security suite's public checks).

## Exec bridge (`POST /api/exec/tool`)

Always `tokenMatches` (even loopback — drive-by POST defense). Params coerced (JSON string → object;
null/array → `{value}`). `PI_WEB_TOOLS` allowlist. Audit entry `{at, tool, params(≤300ch), outcome}`
kept last 50, amended after execution, exposed via `/api/debug/state`.

- **Streaming path** (`body.stream && name === "bash"`): NDJSON `ReadableStream`; heartbeat `ping`
  every 15s; `onUpdate` → `{type:"partial", partialResult}`; final `{type:"result"}`; abort signal =
  `AbortSignal.any([AbortSignal.timeout(120000), client-disconnect signal])` — client disconnect kills
  the process tree. The 120s hard cap applies to the non-streaming path too (`AbortSignal.timeout(120000)`),
  which bounds bash BELOW its own 600s per-call clamp — the EFFECTIVE web cap via this bridge is 120s
  (README's "web cap 600s" does not survive this wrapper). No explicit body limit on this route.
- **Plain path**: `tool.execute(uuid, params, AbortSignal.timeout(120000))`; thrown errors return HTTP
  200 with `{isError:true}` so the model's retry framing sees tool output (a bare success would read as
  "edit worked").

## Workspace file endpoints (picker)

- `GET /api/ws/files`: `assertInsideRoots(mustExist)` → `hasDotSegment()` 403 (dotfile *segments*
  rejected; the allowlist `isPromptViewPath()` permits `.pi` itself for listing and the three prompt
  files) → `readdirSync(withFileTypes)`, dot-entries filtered (except allowlisted inside `.pi`), per-entry
  stat (size/mtime), dirs-first name-sort. Paths returned workspace-relative `/`-separated; errors have
  absolute paths stripped (`stripWs` → `~`).
- `GET /api/ws/file`: **token always required** (file content is a secrets oracle for anything not
  dot-prefixed). 8MB cap; `IMAGE_MIME` extension map → base64; text via 8KB NUL-sniff; binary → 400.

## LLM proxy (`/api/proxy`)

`buildTarget()`: `?url=` (optionally + path suffix after the mount), decoded once. Protocol allowlist
http/https. **SSRF guard (`proxyTargetBlocked` + `dottedFromInet`)**: rejects hostnames that are/become
private, loopback, link-local (incl. cloud metadata 169.254.169.254), CGNAT, benchmark 198.18/15,
multicast/reserved, `localhost`/`*.local`/`*.internal` — including **inet_aton forms** (`127.1`,
`2130706433`, `0177.0.0.1`, `0x7f.1`), **IPv4-mapped IPv6** in all spellings (`::ffff:127.0.0.1`,
`0:0:0:0:0:ffff:127.0.0.1`, `::ffff:7f00:1`), expanded IPv6 loopback/unspecified, and FQDN trailing
dots — applied to the initial target AND every redirect hop. **Depth-2 — resolved-address
validation (2026-10-21 commit review P2)**: `proxyLookup()` (the custom `dns.lookup` wired into the
agent via `connect.lookup`) resolves with `all:true`, classifies EVERY resolved address through
`ipAddressBlocked()` (loopback, RFC1918, CGNAT, link-local/metadata, ULA fc00::/7, fe80::/10,
multicast, unspecified/0.0.0.0/8, IPv4-mapped/compatible, 6to4-embedded v4; unparseable → fail
closed), rejects the connect when NOTHING allowed remains (error surfaces through the fetch's
`cause` — `handleProxy` unwraps `err.cause.message` so the block reason is visible instead of a
bare "fetch failed"), and PINS the allowed address(es) for the socket — `net.connect` uses exactly
what the lookup returned (no second, unvalidated lookup); TLS SNI/cert still verify against the
original hostname (the URL is never rewritten). A DNS name resolving to 127.0.0.1 (localtest.me,
*.nip.io) is therefore rejected at connect; every redirect hop re-enters the same lookup.
`ipAddressBlocked` is deliberately separate from `proxyTargetBlocked` — that function blocks
IP-literal HOSTNAMES by design and would reject every resolved address. Accepted residual: NAT
hairpin/DNAT (a public IP DNAT-ing to an internal host); env HTTP(S)_PROXY is irrelevant (per-request
dispatcher, undici does not honor env proxies by default). Origin check: `origin ===
new URL(c.req.url).origin` (Host-derived — kept as depth; the middleware browser-origin gate is the
primary boundary now).
`linkAborts()`: client `req.raw.signal` + incoming `aborted` + outgoing premature `close` → one
AbortController. `passRequestHeaders()` drops hop-by-hop + `cookie` + `x-pi-web-token` + others, forces
`accept-encoding: identity`. Body buffered via `c.req.arrayBuffer()` (≤25MB per `MAX_INBOUND`).
`undiciFetch` with a pinned `UndiciAgent` (16 connections, pipelining 1, keepAlive 30s, connect
timeout 30s, **headersTimeout/bodyTimeout 0** so SSE can stream forever). **Redirects are followed
MANUALLY** (max 5 hops): each hop re-applies the protocol allowlist + `proxyTargetBlocked`, and a
**cross-host hop strips `Authorization`** from the forwarded headers (spec-fetch behavior; the proxy
otherwise forwards caller auth to the first hop BY DESIGN — that is how provider keys reach the
upstream). 303 (and 301/302 on POST) downgrade to GET without a body.
`pinAndPipe()`: manual `ReadableStream` pulling `upstream.body`; **stall watchdog** every 5s — no bytes
for `PROXY_IDLE_MS` (150s) → `reader.cancel` + `controller.error("upstream stalled")`; abort → cancel +
close. `passResponseHeaders()` drops `set-cookie` etc., forces `no-cache, no-transform` +
`x-accel-buffering: no`. No `Access-Control-Allow-Origin` is added (same-origin use only).

## Static serving

`getIndexHtml()`: injects manifest-hashed `/assets/app-*.js|.css` into index.html, cached by
manifest mtime. Catch-all `app.get("*")` (registered AFTER all /api routes): decodes the path,
rejects `api` prefixes, resolves under PUBLIC (prefix containment, not realpath), ETag
`W/"size-mtime"` with 304 support, `Cache-Control: no-cache`, serves precompressed `.br`/`.gz` for
>2KB files when the client accepts. Quirk: a `body2()` helper is defined and called but its return
value ignored, then identical logic repeated (double reads) — dead code.

## Session worker store (`session-worker.mjs`)

JSONL: line 1 = metadata, remaining lines = messages. Worker holds an in-memory `cache` (id →
{metadata, messages}); first `list/get/put` triggers `loadFromDisk()` (reads all `*.jsonl|*.json` in
`sessionsDir`, skips corrupt). `putOne` is **serialized per id** through a promise chain and writes a
**unique** `.tmp` (timestamp+rand) before rename — the parentPort handler is async, and with the hub
persisting every turn while browsers push `/ws/sync` puts, two overlapping puts for the same id used
to race on the shared `.jsonl.tmp` path (rename → ENOENT, breaking sync — fixed 2026-10-21). Failed
writes clean their tmp; boot deletes stale `.tmp` leftovers; `delOne` drops the chain. Corrupt files
are skipped on load. `SESSION_ID_RE = /^[A-Za-z0-9_-]{1,80}$/` gates ids on both threads. Main thread
wraps ops in `storeOp()` (promise map keyed by a monotonically increasing id; worker replies
resolve/reject).

## `/ws/sync` hub (`syncConn`)

Client set with per-client `watch` set; 20s ping/pong liveness sweep (`terminate` + drop on missed
pong). Inbound (`MAX_INBOUND` size guard): `list` (1s cache), `put` (id regex; accepts native `{jsonl}`
or the browser's legacy `{data:{messages...}, metadata}` — converted line-by-line, counted in
`legacySyncPuts` for shim removal), `get` (returns `{jsonl, metadata, data:{messages}}`), `watch`
(add + immediate `pushWatched`), `delete`. After put: `broadcastSessions()` (300ms-coalesced,
invalidates `listCache`) + `pushWatched(id)` to watchers — same body shape as the explicit `get`
branch (`{type:"session", id, data:{messages}, metadata, jsonl}`; before 2026-10-21 `pushWatched`
serialized `data: j.data` which was undefined, so watched updates carried NO body). Backpressure-aware
via `MAX_BUFFERED` 4MB.

## Runtime status frames (fable5, 2026-10-21)

The hub tracks an in-memory runtime per session (status/startedAt/turn/currentTool/lastText/
pendingPrompts); boundaries + assistant message_end fire `onRuntimeChange` → `sendRuntime()` pushes
`{type:"runtime", runtime:{...rt, clients}}` to ALL syncClients IMMEDIATELY (no coalesce/cache — the
client applies it outside its 5s throttle, seq-guarded: stale seq dropped, idle deletes the entry,
MAX-seq idle from discard()). `enrichedSessions()` embeds NON-IDLE runtime (idle = absence) into
`/ws/sync` sessions frames and `GET /api/sessions`. Memory-only: a restart leaves everything idle.

## Server-side agent hub (`agent-hub.mjs`, non-default path)

**retry / auto-retry (2026-10-23, user request)**: `hub.retry(id, {reason})` resumes a FAILED
run at the failure point instead of re-sending the prompt. `_dropFailedTail()` pops the trailing
assistant message(s) with `stopReason` `"error"`/`"aborted"` plus toolResults left orphaned by
them and repairs a half-finished tool call (dangling `toolCall` without `toolResult` — the same
repair `prompt()` does), then `agent.continue()` re-issues the failed model call against the SAME
transcript: the user turn stays exactly once and completed tool calls are NOT re-run. Fallback
when the tail is an assistant message: re-send the last user turn, dropping it first so it is
never duplicated. `dropped === 0` → `{ok:false, reason:"nothing to retry…"}` (never regenerates a
healthy turn); guarded by promptLock + idle/not-compacting. Versions are untouched, so an ✎ edit
whose resubmit failed keeps its parked delta (`data/sessions/<id>.versions.jsonl`). WS
`{type:"retry"}` → ack `{type:"retried"}` (the run streams as normal agent events, like prompt).
`hub.setAutoRetry({enabled, attempts=5, delayMs=3000, maxDelayMs=30000})` — the hub is
constructed with this default ENABLED (2026-12-06 fix: it used to stay undefined = disabled
until a WS client attached; REST prompts and peer child runs have no attach). The client
still pushes its setting (`localStorage pi.autoRetry`, default ON) on every attach and
overrides it. `_maybeScheduleAutoRetry()`
runs from `agent_end` when `_isRetryableError(msg)` matches transient failures only
(429/rate-limit/quota/overloaded, 5xx, ECONNRESET/ETIMEDOUT/"fetch failed"/socket hang up/…), NOT
auth/context overflow. Default waits are **3s, 6s, 9s, 10s, 30s** (later attempts repeat 30s);
custom base delays use exponential backoff. Jitter is 10–20% capped at 5s, and Retry-After wins up
to 5 minutes. Arena guidance (2026-12-06): NVIDIA `queue max_wait_ms limit reached (current=X,
limit=Y)` is an ADMISSION cap, not a Retry-After — the numbers are NOT parsed into a sleep; on that
body the first 3s hop is skipped (first retry ~6s) so we do not immediately re-stampede the queue.
A global in-flight LLM semaphore (`PI_WEB_LLM_CONCURRENCY`, default 2) bounds cross-session
concurrency, since lockstep retries keep the router queue pegged. Same-turn retry is safe for this
admission 503 (no generation started); mid-stream deaths drop the partial tail so tools are not
re-executed. A dispatch `{ok:false}` or
throw no longer kills the chain silently: it is logged and the next attempt is scheduled (stale chains
after user actions are ignored). `entry.retryAttempts` caps the chain and resets on success/user action;
runtime carries the actual countdown. Failure detection accepts `stopReason==="error"` OR a
bare `errorMessage` (matching the peer path). Timers are cleared by abort/discard/shutdown/prompt/edit/manual
retry. Tests: `tests/retry.test.mjs` (74 checks: exact Kimi overload messages, admission-cap semantics, dispatch recovery, no-attach default, concurrency cap).


Agent per session (**the DEFAULT chat path since 2026-10-21**); `getApiKey` reads `.pi/auth.json`
server-side (keys never sent to clients); `persist()` → worker store. **The loop is fully server-side**:
tools = `builtinTools + extensionTools` run IN-PROCESS via `getTools()` (same objects as the exec
bridge), `systemPrompt = effectiveSystemPrompt()` (WEB_SYSTEM.md precedence), default model from pi
`settings.json default_model` via `defaultModelId`. `prompt(sessionId, content, images)` repairs
dangling toolCalls (Anthropic/OpenAI validity) and inlines composer images for queued follow-ups;
`/ws/agent` attach ALWAYS ensures the hub session exists (fresh sessions have no store entry —
`setThinkingLevel` was a crash on `entry.agent` before 2026-10-21). Events: every event seq-stamped +
broadcast to `/ws/agent` clients;
user-message ends persist immediately, others debounced 400ms with a 2s maxWait. **Steering** (2026-10-22):
`prompt()` checks `isStreaming` BEFORE the promptLock (the lock serializes whole runs — the old in-lock
queued path was effectively dead) and holds a mid-run send via `agent.steer()`: pi-agent-core injects
it at the next turn boundary (after the current thinking/toolcall completes). Depth 1
(`followUpCount`); pending state lives on the entry (`pendingPrompt` UI payload + the exact message
object for reference-equality consumption tracking), is part of every state snapshot, and deltas go
to all devices via `emitSteering()` (`{type:"steering"}` frames, buffered during attach like agent
events). `cancelSteering()` clears pi's queue + entry tracking (✎ edit = cancel + client-side
composer prefill; ✕ = cancel). A pending message survives abort/error and injects at the next run's
start (pi's initial steering poll). `_writeSession`
persists FULL message objects (2026-10-22 — the old `{role, content, timestamp}` projection stripped
toolResult.toolCallId, so after a restart the rehydrated history produced `role:"tool"` messages
without `tool_call_id` and nvidia NIM 400'd every prompt, permanently; error/stopReason/usage now
survive restarts too). `getSession` runs restored messages through `normalizeRestoredMessages()` —
re-links orphan toolResults to the preceding assistant's toolCall blocks in order, strips still-
unmatched toolCalls, drops unmatchable orphans (idempotent; the one-time bulk repair script was
removed once it had been run everywhere, 2026-10-25). `attach()` =
subscribe-first: buffers events via a per-session `entry.buffer` hook while snapshotting (2026-10-21 —
the old global broadcast swap was not reentrant), then delivers snapshot + buffered (dedup by seq).
`prompt()` queues ONE follow-up while streaming (depth 2+ rejected). Eviction: idle >30min (flush
first) or LRU beyond HOT_AGENT_CAP+5 — non-streaming sessions only, so a live run is never evicted.
`flushAll()` exists for bulk flush; the shutdown path uses `shutdown()` (abort live runs + immediate
persist per session) — wired to SIGINT/SIGTERM/SIGBREAK/stdin-close in server.mjs since 2026-10-21.
`onEvents()` backs the SSE endpoint via the per-session subscriber Set (no swapping).

## Data reduction on the agent path (`setDataReduction`, 2026-10-25 — contract)

The browser owns the image half of the data plan (see `docs/client.md` → "the composer's image
pipeline"); the SERVER owns the stream half, because the deltas are pumped server-side. The pure,
tested decisions live in `lib/thinking-flush.mjs` (`resolveStreamPolicy(kind, net, settings)`,
`createThinkingGate`), `lib/stream-reduce.mjs` (the per-connection reducer) and
`lib/data-reduction.mjs` (`coalesceTurn` — a library helper the bench and suites use; the SHIPPED bound is the gate's own `maxBytes`, see guarantee 2).

**Status: IMPLEMENTED and OFF by default** (2026-10-25). `server.mjs`'s `agentConn` dispatch handles
`setDataReduction` and stores the config on the CONNECTION (`ws.__reducer`); the delivery boundary is
the per-socket loop in the hub's `broadcast()` callback, which runs `reducer.transform(msg)` per socket
and sends whatever it returns (a frame, a truncated snapshot, an ARRAY of two frames, or nothing). A
socket that never opts in keeps `enabled === false`, so that loop stays byte-for-byte the old one.
Pure logic: `lib/stream-reduce.mjs`; suites: `tests/stream-reduce.test.mjs` (50 checks) and
`tests/stream-reduce.e2e.mjs` (7 checks over a real socket), plus `tests/media-egress.e2e.mjs` for the
media routes.

Debug it on its own port:

```
PORT=8899 PI_WEB_DATA_REDUCTION_DEBUG=1 npm start      # then open http://localhost:8899
# Settings → Data use → Reasoning & stream: Paragraph / Turn end / None
# one [data-reduction] line per block: modes · forwarded · dropped (bytes) · flushes
```

### The frame (per connection, like `set-auto-retry`)

```jsonc
c→s { type: "setDataReduction", id, net: "wan", imageLevel: "medium", thinkingLevel: "paragraph",
      thinking: { mode, minBytes, maxBytes, maxLines, idleMs, maxHoldMs },
      text:     { … }, tool: { … } }
s→c { type: "data-reduction", id, ok: true, enabled, streamMode, kinds: { thinking, text, tool } }
```

`src/ui/data-settings.ts` sends exactly this through the optional `agent.setDataReduction()` call
(Settings → Data use); a connection that never sends it stays LIVE, and an unrecognised mode falls
back to `off`, never to a stronger reduction.

### Image retention (`imageRetention` in the same frame, 2026-10-28)

`"server"` (default) writes the encoded blob under `data/media/<hash[0..1]>/<hash>`; `"browser"` keeps
it in the in-memory LRU only, so the owning device re-uploads after a restart (the composer then shows
the `type: "note"` frame "N image(s) are no longer on the server — re-attach them to resend").

It is **per session, per attached requester** — `agentHub.setMediaRetention(sessionId, socketId, mode)`
(the socket id comes from `socketId(ws)`, cleared on close via `clearMediaRetention`):

* "browser" wins while ANY attached device asks for it (strictest first — the bytes are never written);
* the session's last explicit choice is STICKY on the entry, so a phone that said "browser" is not
  undone by its own disconnect;
* a session nobody has an opinion about follows the process default (`setMediaPersist`, used by
  `PI_WEB_*` setups and the POST route).

Before this the flag was ONE process-wide boolean assigned from a per-connection frame: the last device
to attach decided for every session on the server, and the value stuck after it left (external review
I3). The upload route keeps its per-request `x-pi-media-retention` header, so the bytes and the hub's
bookkeeping agree.

**Persistence is redacted too** (external review I2): `_writeSession()` stores
`{type:"image", mimeType, hash, bytes}` in the session file (bytes → the media store, honoured
retention) and `_ensureEntry()` hydrates the hashes back to base64 at load, so the model path is
unchanged. A session file therefore never carries image base64 — the old shape wrote ~0.75 bytes of
base64 per image byte to disk (526 KB measured in one real session), whatever the retention said.
`hub._writeSession`/`hydrateImages()` are covered by `tests/hub-hydration.test.mjs` §I2.

### What the reducer does (`lib/stream-reduce.mjs`, one instance per connecting socket)

* per kind (`thinking` | `text` | `tool`) keep ONE `createThinkingGate(policy)` per streaming block,
  rebuilt at `message_start` and dropped at `message_end` / `turn_end` / `agent_end`;
* a coalesced frame is a **TRUNCATED SNAPSHOT**, never a delta: the client renders
  `state.streamingMessage = ev.message`, so the frame must carry exactly what has been delivered
  (`truncateStreamSnapshot`); a `toolCall` part inside the snapshot is never hidden;
* `mode: "off"` (level `none`) = today's behaviour: forward every delta, no state;
* `mode: "end"` (level `turnEnd`) = forward nothing until the block ends; the complete text arrives with
  `message_end`, which is history and is ALWAYS forwarded;
* `tool_execution_update` is thinned to one frame per `idleMs` (the client renders tool output from the
  RESULT message, so these are liveness hints) and dropped entirely in `end` mode;
* `message_end` / tool results / `runtime` / `retry` / version frames pass through unchanged.

### Guarantees (non-negotiable)

1. **Always flush on error/abort** — a dying turn returns TWO frames (the held text, then the error)
   so the reasoning that was in flight is still readable and the failure is never swallowed; and
   `runtime` frames/pings keep flowing so a NAT/browser timeout cannot kill a quiet socket.
2. **Per-connection memory bound**: every gate has a byte cap (`maxBytes`, 256B-8KB by kind) and a hard
   visibility ceiling, and REACHING the cap EMITS the buffer — there is no unbounded growth to fall back
   from (`coalesceTurn`'s own `capBytes`/live-fallback path exists as a library helper, but the shipped
   reducer never buffers that far).
3. **Nothing changes for history**: coalesced frames are still the same full snapshots, so the client's
   IDB write-through, `haveTo` and the tail-first/sparse-attach model are untouched (a warm reopen stays
   0 bytes). Do not redact or reshape transcript egress here — that is the media route's job.
4. **Frames must clear the socket's deflate threshold** (`perMessageDeflate.threshold: 1024` in the
   agent WSS): `ws` skips the compressor below it, and a 67-byte per-delta frame is the worst case. That
   is why the thinking presets use `minBytes ≥ 1024` (the ANSWER keeps a deliberately small 128B floor,
   so prose streams) with a soft idle rule + a hard visibility ceiling
   (`maxHoldMs`) — measured, not guessed:

   | stream policy | wire bytes | frames | first text |
   |---|---|---|---|
   | live (level `none`) | 23.2 KB | 346 | 0 ms |
   | `paragraph` (level `paragraph`, wan) | 1.4 KB | 9 | +1.6 s |
   | turn end (level `turnEnd`) | 0.2 KB | 1 | +13.8 s |

   (`npm run bench:data` — now `ws-diag/data-reduction.bench.mjs`, i.e. a diagnostic, not a test —
   prints the full table: images, streams, tool output, resize budget.)
5. **Steering while buffering**: a steer that arrives mid-block must still be accepted (it is injected
   after the current thinking/tool call completes). Hide nothing, drop nothing — the buffered text is
   flushed first.

### Numbers the hub must not "fix"

* every gate emits at its own `maxBytes` (never grows without bound); thinking/tool frames ≥ the
  deflate threshold, the answer's 128B floor is the one deliberate exception (prose latency beats a few
  hundred bytes); `firstBytes` (64B thinking / 32B answer / 512B tool) releases the FIRST chunk
  immediately so a coalescing policy still paints instantly;
* thinking lighter on `lan` (256B floor, 0.8s idle), heavier on `metered` (1KB floor, 2.5s idle, 4s ceiling);
* an unknown `kind` is treated as `thinking` (never as a silent no-op).

## Subagents / peers (2026-10-31, plan-subagents.md M0–M2)

A **peer** is a child agent the main agent delegates to: its own role prompt, its own narrowed tool set,
its own session (so the user can open its transcript). It is NOT a new store or a second agent framework —
`hub.spawnPeer()` creates a normal session with `role` + `parentSession`, and everything that already
works on a session (attach, `/range`, IDB cache, versions, compaction, media redaction, retry, abort)
works on a peer unchanged.

| Piece | What it does |
|---|---|
| `lib/peer-roles.mjs` | role files: `.pi/agents/<role>.md` + frontmatter (`name`, `description`, `tools`, `acceptanceRole`, `thinking`, `model`, `systemPromptMode`). `toolsForRole()` is the SECURITY boundary: a role can only narrow the process tool set, `acceptanceRole: read-only` is a hard floor (no write/edit/bash/…), and no peer ever gets `subagent`. Shipped: `reviewer`, `oracle`, `scout`, `worker`, `delegate`. |
| `lib/peer-lifecycle.mjs` | the journal (`peer_started` / `peer_ended`), `peerStatusOf()` = pure f(journal, live agents), budgets (`checkPeerBudget` before an Agent exists), and the frozen tool-result schema (`status`, `peerId`, `sessionId`, `role`, `model`, `usage`, `error`, `summary`, `truncated`) with a UTF-8-safe 32 KB cap on `summary` only. `usage` is derived from the child's MESSAGES (never accumulated per event — `message_end` and `turn_end` carry the same numbers), and `peerId` is what every follow-up verb and the UI's transcript link address. |
| `peer-supervisor.mjs` | owns lifecycle: child promises, the abort TREE, the caps, the heartbeat. `subagent.execute()` only does `await peers.wait(id)` — no hub lock is held across a child run (the deadlock the design review called out). A cancelled run's verdict beats the runner's (a stop must not be reported as "ok"). |
| `peer-tools.mjs` | the server wiring: role files from disk (mtime cache, workspace overrides global), `toolsForSession(sessionId, meta)`, and the `subagent` tool. |
| `agent-hub.mjs` | `spawnPeer`, `_runPeer`, `peersOf`, `remainingPeerBudget`, `controlPeer`, `closePeerJournal`, `_reconcilePeers`. |

**The tool** (`subagent`, one row per delegation): `action: run | list | status | stop | steer | retry`
(+ `role`, `task`, `peerId`, `text`, `all`, `model`). `run` blocks until the peer finishes and streams
progress into the parent's tool row via `onUpdate` (polled from the peer view). The parent gets the
child's FINAL TEXT as a tool result — the child's messages never enter the parent's context (C2/C3).

**Journal + boot reconcile (C18).** A spawn writes its journal entry to the parent's session metadata
BEFORE the run starts (`metadata.peers`), including the child's `sessionId` as soon as it exists, so status,
the transcript and `retry` all survive a restart. On load, `_reconcilePeers()`
closes entries with no terminal state as `aborted` and, when the transcript still holds the unanswered
`subagent` tool call, writes the tool result the model is waiting for. (`normalizeRestoredMessages`
pass 3 usually strips that dangling call first — a provider 400 otherwise — in which case only the
journal needs fixing, which is exactly the phantom-"running" bug the review found.)

**Status + control** (one view, one verb set):

| Verb | WS | REST | Tool |
|---|---|---|---|
| snapshot | `{type:"peers"}` → `{peers, budget}` (also delivered right after `state` on attach) | `GET /api/agent/session/:id/peers` | `subagent({action:"status"})` |
| stop / stop-all | `{type:"peer", action:"stop"\|"stop-all", peerId}` | `POST …/peers/:peerId/stop` | `subagent({action:"stop", all?})` |
| extend | `{type:"peer", action:"extend", peerId}` | `POST …/peers/:peerId/extend` | `subagent({action:"extend", peerId})` — after a wall-clock alarm, adds +10m to the SAME live peer (warning at T-60s, deadline alarm keeps running for a 60s response window, unanswered deadline still times out) |
| steer | `{type:"peer", action:"steer", peerId, text}` | `POST …/peers/:peerId/steer` | `subagent({action:"steer"})` |

| retry | `{type:"peer", action:"retry", peerId}` | `POST …/peers/:peerId/retry` | `subagent({action:"retry"})` |

Every verb maps to the SAME hub operation a session uses (`abort`/`steer`/`retry`) and is ACTOR-SCOPED:
only the parent session may mutate a peer (a peer's own socket is observe-only), an unknown peer is a
refusal with a reason, and stopping an already-finished peer is refused rather than a silent no-op.
Replies echo the new status (`peer-result`, `peers`) so the UI never guesses. Deltas ride the parent's
socket as `{type:"peer", peer}` frames (rate-limited ≤1/250 ms; terminal ones always).

**Caps** (before an Agent is constructed, `PI_WEB_PEERS=off` removes the tool entirely): depth 1 (peers
cannot spawn peers), 3 concurrent per parent, 6 globally, 24 spawns per parent session (cumulative, in
the journal — a restart cannot reset it), 10 min wall clock, 40 turns / 200k tokens per peer. Over-budget
is a terminal error result, never a hang. `PI_WEB_TOOLS` stays the outer per-tool gate.

**Roles on disk**: `/api/peer/roles` lists them (name, description, acceptanceRole, effective tool count,
model, source) so the UI can offer a picker; a workspace `.pi/agents/<role>.md` overrides the global one,
and a broken file is reported, never fatal.

**Peers are not list entries** (C17): session metadata carries `kind: "user" | "peer"` (+ `parentSession`,
`peerRole`), `GET /api/sessions` filters peers out by default (`?kind=all` includes them), and the sync
broadcasts use the same filtered list — so a delegation never fills the sidebar or the client's IDB cache.

Covered by `tests/peer-roles.test.mjs` (33), `tests/peer-lifecycle.test.mjs` (42),
`tests/peer-supervisor.test.mjs` (32), `tests/subagent.test.mjs` (45) and
`tests/subagent-server.e2e.mjs` (17).

## Logging + graceful shutdown / stop CLI (2026-11-22)

**Tee logger** (top of server.mjs): `console.log/warn/error` are wrapped — the original prints to
stdout AND a line lands in `<data>/logs/server-YYYYMMDD.log` (PI_WEB_LOG_DIR overrides) as
`<ISO ts> [info|warn|error] <formatted args>` (util.inspect depth 4, continuation lines indented).
The fd is opened once and reopened on day rollover; writes are SYNCHRONOUS (low volume — WS/LLM
streams never go through console) so the shutdown sequence is on disk even if exit follows.
`logBootMarker()` appends the boot identity. Console boot output ALSO prints the live PID, exact
`npm run stop` / `--force` commands and concrete daily log path. The session worker's console is NOT
patched (separate thread, negligible output).

**Non-Ctrl+C controls:** after the listener starts, server.mjs atomically publishes
`<data>/server-<port>.json` (`kind`, `version`, `pid`, `port`, `bootId`, `startedAt`, `execPath`,
`script`, `cwd`) through `lib/server-info.mjs`. `npm run stop` invokes `stop.mjs`, which reads the
same data-dir token and calls `POST /api/server/shutdown`. That endpoint is **loopback + local-Host
only**, validates any browser Origin even under `PI_WEB_ORIGIN_GATE=off`, and always requires
`x-pi-web-token` (localhost is NOT exempt; HTTP query tokens remain invalid). Its complete `202`
response carries `{accepted,pid,bootId}`; shutdown is scheduled from the ServerResponse `finish`/
`close` event, so `closeAllConnections()` cannot destroy the response before it flushes.

`npm run stop -- --force` tries graceful HTTP first. Only after failure/timeout does it verify the
per-port record and LIVE Windows process (node executable, `server.mjs` command line, creation time
within 5 min, live boot ID when available), then invoke absolute System32 `taskkill.exe` with argument
array `['/PID',pid,'/T','/F']`, `shell:false`. It refuses malformed/wrong-port/stale/wrong-process
records instead of guessing. There is deliberately no `taskkill /IM node.exe` and no killing by port
alone. `--port` / `--data-dir` select a non-default instance.

**Graceful sequence** (`shutdown(reason)`): HTTP, SIGINT/SIGTERM/SIGBREAK and opt-in
`PI_WEB_EXIT_ON_STDIN_CLOSE=1` all share ONE idempotent promise; duplicate triggers log + join rather
than force-exiting. `PI_WEB_SHUTDOWN_TIMEOUT_MS` (default 15000, clamped 1–120s) is a watchdog over
the WHOLE cleanup, including worker termination. A timeout logs the current stage and exits 1.

1. close listener + all connections; log elapsed time.
2. `terminalHub.closeAll()` — kill-tree shells and close terminal clients/WSS; log live count.
3. `agentHub.shutdown()` — abort runs and immediately persist every hub session.
4. drain `storePending` (≤5s), then await `sessionWorker.terminate()` and log completion.
5. remove the PID record only if its PID+bootId still match this process; never remove a newer boot's
   record. Log `PID record removed`, then `complete in <ms>ms — bye` and exit 0.

Tests: `tests/shutdown.test.mjs` retains the stdin-close, real terminal/store and JSONL durability
coverage. `tests/server-stop.test.mjs` covers token/Origin/GET rejection, complete 202, stage logs,
PID cleanup, CLI graceful stop, a REAL verified force kill of an isolated scratch server, and
malformed/wrong-process/stale-PID refusal.

## Upgrade routing (`serve().on("upgrade")`)

1. Non-loopback without token → 401 + destroy.
2. **Browser-origin gate for `/ws/sync` + `/ws/agent` (2026-10-21)**: browsers ALWAYS send Origin on WS
   handshakes (WS has no CORS) — a present Origin must be in `ALLOWED_HOSTS` even from loopback
   (rebinding presents an attacker Origin over a loopback socket); a MISSING Origin = non-browser
   client and keeps the token-gate behavior.
3. Path dispatch: `/ws/sync` and `/ws/agent` → shared 25MB-maxPayload WSS; `/ws/terminal` →
   `terminalHub.handleUpgrade()` (its own size-capped WSS + Origin allowlist, missing Origin allowed
   only for loopback); anything else destroyed.
