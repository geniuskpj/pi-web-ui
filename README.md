# pi web

Browser chat UI for pi agents (`@earendil-works/pi-agent-core` + `pi-ai`).
Preact frontend, Hono server, esbuild bundle. The agent loop runs **on the server**.

```bash
npm i
npm run dev            # build + start → http://localhost:8787
npm run build          # bundle only
npm start              # start without rebuilding
```

## Setup

Precedence: exported shell env > `.env` next to `server.mjs` > built-in defaults. The app runs with **no** env vars set. `.env.example` lists every knob.


| What | Where | Default |
|---|---|---|
| keys, providers, models | `$PI_DIR/auth.json`, `$PI_DIR/models.json` | `~/.pi` |
| workspace (bash cwd + fs root) | `$PI_WS` | parent of `PI_DIR` |
| sessions, token, logs, images | `$PI_WEB_DATA_DIR` | `<repo>/data` |

A provider you write yourself — `models.json` (note `api` is inherited by every model; `cost` is optional and defaults to zero so local models need no prices):

```json
{ "providers": {
    "local": { "baseUrl": "http://127.0.0.1:8080/v1",
               "api": "openai-completions",
               "models": [{ "id": "qwen3-coder" }] } } }
```

An OpenAI-compatible endpoint needs no key (it sends `Bearer none`). Real keys go in
`auth.json`, one per provider.

From another device (phone, LAN, DDNS): non-loopback peers need the API token, written to
`data/auth-token.txt` on first boot. The UI asks for it once and stores it locally.

## Stop & logs (Windows)

From another terminal — no console `Ctrl+C` required:

```bash
npm run stop             # graceful: authenticated HTTP shutdown
npm run stop -- --force  # only if graceful hangs; verified PID/taskkill fallback
```

The server writes `<data>/server-<port>.json` after listening and removes it on clean exit.
`stop.mjs` reads `auth-token.txt`, calls `POST /api/server/shutdown`, and waits for the exact PID.
The endpoint is loopback-only and requires the token even on localhost. `--force` still tries HTTP
first; it never guesses a Node process or uses `taskkill /IM node.exe`. It validates the PID record,
live boot ID, executable, `server.mjs` command line and process creation time before `taskkill /T /F`.

For another port/data dir: `npm run stop -- --port 9188 --data-dir C:/path/to/data`.
Boot output prints the actual PID, exact stop commands and the daily log path
(`<data>/logs/server-YYYYMMDD.log`); shutdown logs name every cleanup stage and any timeout.

## Architecture

```
    Browser (any device)                  Node server (:8787)
 ┌────────────────────────┐        ┌──────────────────────────────────┐
 │ Preact UI (src/ui/)    │  HTTP  │ server.mjs       Hono app        │
 │  chat · composer       │◄──────►│  REST · static · bash bridge     │
 │  find · files · dock   │   WS   │ agent-hub.mjs    agent loop      │
 │  settings · sessions   │◄──────►│  one Agent per session + tools   │
 │ localStorage           │        │ session-worker.mjs  JSONL mirror │
 │ IndexedDB chunk cache  │        │ terminal-hub.mjs    shell        │
 └────────────────────────┘        │ lib/*               pure logic   │
                                   └───────────────┬──────────────────┘
   .pi/auth.json · models.json                     │
   data/sessions/*.jsonl · data/media/             ▼ direct LLM calls
                                              provider API
```

| Channel | Endpoint | Carries |
|---|---|---|
| REST | `/api/*` | sessions, files, config, bash bridge |
| WS | `/ws/agent` | one socket per session: prompts in, agent events out |
| WS | `/ws/sync` | session metadata between devices |
| WS | `/ws/terminal` | the dock's shell |
| token | `PI_WEB_TOKEN` | required by every non-loopback peer |

## Features

**Chat**
- Server-side agent loop: a run keeps going when the tab or phone closes, and every attached device sees the same live stream.
- Streaming render: plain text while streaming, markdown once the message ends; tool rows keyed by `toolCall.id`.
- Steering: sending mid-run holds the message as a chip (✎ pull back, ✕ cancel) and injects it at the next step boundary.
- Retry resumes at the failed call; auto-retry covers rate-limit, network and transient 5xx errors (default 5 attempts with 3s→6s→9s→10s→30s waits, bounded jitter, Retry-After + NVIDIA queue-wait support, and dispatch-failure recovery; configurable).
- Thinking blocks collapse; thinking level is switchable from the composer or Settings.
- Attachments: workspace text files inlined as fenced blocks; images are sized from their header,
  re-encoded to the *Images* level (resize + webp) and uploaded as binary, so the prompt carries a
  content hash and the model gets the bytes back server-side.
- Compact summarizes older history in place and keeps the recent tail; every ✎ edit parks a restorable version.

**Sessions**
- Tail-first loading: a large session attaches only the last ~1MB, older turns load on demand.
- IndexedDB chunk cache: reopening a warm session costs zero network; rewritten generations are collected by date.
- Display by user turn: the last N turns are visible (Settings → Composer → *Turns visible*, default 3), ⤒ loads one more per click.
- Multi-device: attach from another browser or phone, watch or continue the same run.
- Find in conversation (`Ctrl/Cmd+F`): server-side search over the whole session, hit list with turn context, in-place jump or read-only peek.

**Files & tooling**
- File explorer: browse and preview (syntax highlighting, line numbers, images), multi-select to attach.
- Contents search: `rg` on the server, results grouped per file, click to open at the hit line.
- Terminal dock: a real shell in the bottom dock (pty tier, or pipes with a generated rc), OSC 133 exit codes, replay buffer, drag-resize.
- Every `bash` tool row links straight to that dock.

**Models & providers**
- The picker lists only providers you can run: entries in `.pi/models.json` or keys in `.pi/auth.json`.
- Models come from the pi-ai catalog, pi's `models-store.json`, your `models.json` and the provider's own `/models` (boot + periodic refresh). Discoveries accumulate as last-known-good: transient failures or shorter responses do not make models disappear, and stale config responses cannot overwrite newer ones.
- Keyless OpenAI-compatible endpoints work as-is, so local llama.cpp/vLLM/Ollama servers need no credentials.
- Google Gemini defaults to Google's OpenAI-compatible endpoint (`https://generativelanguage.googleapis.com/v1beta/openai`), so the real `@google/genai` SDK is not needed; its intentional CJS stub remains inert. Unsupported `store` payloads are omitted, and the live path is verified with `gemini-3.5-flash-lite`.
- Tool-using Gemini turns use native `generateContent` instead, preserving `thoughtSignature` on function calls and responses. Legacy unsigned calls use Google's `skip_thought_signature_validator` fallback. Duplicate model ids/display names, including the `models/` discovery prefix, are collapsed in the picker.

**Subagents**
- The main agent can delegate to a **peer**: a child agent with its own role prompt (`reviewer`, `oracle`,
  `scout`, `worker`, `delegate`, or your own `.pi/agents/*.md`), its own narrowed tool set (read-only roles
  literally cannot write), and its own **session**. Click the peer's chip under the composer (or `↗ peer
  transcript` on the tool row) to read its chat while it works.
- Peers are watched and controlled from the same place: live status, elapsed time, current tool, Stop /
  Stop-all, Steer and Retry — from the UI, from `POST /api/agent/session/:id/peers/…`, or by the agent
  itself via the `subagent` tool. `PI_WEB_PEERS=off` disables the whole feature.

**Settings**
- Model and thinking level, turns visible, API keys (import from pi or add), Data use (image level,
  stream level, image retention per device — sticky per session), theme, server token, auto-retry.

## Source

| Path | Job |
|---|---|
| `server.mjs` | Hono app: auth, REST, static, exec bridge, WS upgrade |
| `stop.mjs` | graceful HTTP stop + verified Windows process-tree fallback |
| `agent-hub.mjs` | one Agent per session; events fan out to attached devices |
| `session-worker.mjs` | JSONL session writes in a worker thread |
| `terminal-hub.mjs` | shell sessions for the dock (pty tier or pipes) |
| `lib/` | pure logic: system prompt, model catalog, search, stream reduction |
| `src/ui/` | Preact views: chat, composer, find, files, settings, terminal |
| `src/*.ts` | client plumbing: boot, agent adapter, storage, sync, tools |

## Releases

Every push to `main`/`master` that passes CI publishes four server artifacts to a GitHub Release
tagged `build-<run>`: the Node packages `pi-web-ui.tar.gz` (Linux/macOS) and
`pi-web-ui-windows.zip`, plus standalone Bun packages `pi-web-ui-bun-linux-x64.tar.gz` and
`pi-web-ui-bun-windows-x64.zip`. Main/manual builds also publish Tauri WebView shells for Linux and
Windows, for six artifacts total. See [docs/binaries.md](docs/binaries.md) for runtime requirements
and [docs/release-notes.md](docs/release-notes.md) for release contents. Node package: unpack,
optional `.env`, `npm start`. Bun/desktop package: unpack and run—no Node, Bun, or Rust required.

## Configuration

| Env | Default | Purpose |
|---|---|---|
| `PI_WEB_ENV_FILE` | executable/server directory, then launch directory, `.env` | explicit config-file override; exported variables still win |
| `PI_DIR` / `PI_WS` | `~/.pi` / its parent | pi config dir · workspace root (override with `.env` — see `.env.example`; nothing needs to be exported) |
| `PORT` / `HOST` | `8787` / `0.0.0.0` | listener |
| `PI_WEB_TOKEN` | auto-generated | gate for `/api/*` + `/ws/*` from non-loopback peers |
| `PI_WEB_ORIGIN_GATE` | `auto` | host allowlist strictness: `auto` · `strict` · `off` |
| `PI_WEB_DEBUG` | off | verbose server logging |
| `PI_WEB_SHUTDOWN_TIMEOUT_MS` | `15000` | whole-shutdown watchdog (1–120s) |
| `PI_WEB_LLM_CONCURRENCY` | `2` | max in-flight LLM calls across sessions (`0` = unlimited); avoids shared-router queue 503s |
| `PI_WEB_BLOCKED_PROVIDERS` | `github-copilot` | providers excluded from the catalog entirely (`none` = none blocked) |
| `PI_WEB_TOOLS` | all | comma-separated tool names to enable; omit a name to disable that tool (e.g. drop `subagent` to disable peers/arena; `PI_WEB_PEERS=off` disables all peers) |

Full table: [`docs/architecture.md`](docs/architecture.md) §Environment.

## Docs

| Doc | Start here when you touch |
|---|---|
| [`docs/architecture.md`](docs/architecture.md) | anything — module map, data flows, trust model |
| [`docs/server.md`](docs/server.md) | endpoints, tools, exec bridge, provider catalog, WS hubs |
| [`docs/client.md`](docs/client.md) | boot, rendering, find, storage, sync, data use |
| [`docs/terminal.md`](docs/terminal.md) | the shell dock end to end |
| [`docs/binaries.md`](docs/binaries.md) | Bun standalone servers, Tauri desktop shells, CI artifacts |

Also: `docs/features.md` (versions, retry, compact, bundling), `docs/lessons.md`
(contracts and incident lessons), `bugs.md` (open items).

Tests: `node tests/<file>` runs one suite; `npm run test:<name>` for the scripted ones.
