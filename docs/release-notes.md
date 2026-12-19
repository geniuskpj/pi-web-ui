# Release notes — pi-web-ui

> How releases work: on every push to `main`/`master`, once all CI matrix jobs (Ubuntu + Windows ×
> Node 24/25) are green, `.github/workflows/ci.yml` attaches **four server packages** to the GitHub
> Release tagged `build-<run_number>`: `pi-web-ui.tar.gz` (Node on Linux/macOS),
> `pi-web-ui-windows.zip` (Node on Windows), `pi-web-ui-bun-linux-x64.tar.gz`, and
> `pi-web-ui-bun-windows-x64.zip`. Main/manual builds also attach Tauri desktop shells for Linux and
> Windows, for six artifacts total. Node and Bun packages both bundle their server dependencies;
> production `node_modules` is not shipped. `softprops/action-gh-release` fills the body with this file
> (`body_path`) **plus** GitHub's auto-generated "What's Changed" list from merged PRs / pushed
> commits. Edit this file when a release is cut; the body of the previous release stays in the
> GitHub Releases tab.

Install:

```bash
# Linux/macOS
tar -xzf pi-web-ui.tar.gz && cd pi-web-ui
# Windows (PowerShell)
Expand-Archive pi-web-ui-windows.zip; cd pi-web-ui   # or right-click → Extract All

cp .env.example .env       # optional — every value has a default; PI_DIR defaults to ~/.pi
npm start                  # build is already in the archive; no npm install needed
```

Bun/desktop users unpack and run directly instead. Keep `photon_rs_bg.wasm` beside the Bun server
(the archive already has that layout); no Node/Bun/Rust installation is needed. Desktop requirements
are WebView2 on Windows or WebKitGTK 4.1 on Linux. See [binaries.md](binaries.md).

## Standalone packaging + title/effort fixes

- Added Bun 1.4.4 standalone server builds for Linux and Windows, with the UI and session worker
  embedded and photon WASM beside the executable. CI smoke-tests clean deployments.
- Added optional Tauri desktop shells (WebView2/WebKitGTK) built by GitHub Actions; no local Rust
  installation is required. The GUI embeds the **Bun** runtime (smaller memory footprint than Node):
  server and worker are bundled with Bun, while OpenAI is bundled with esbuild, so provider code is not
  duplicated on disk. Ubuntu cross-builds the Windows PE64 GUI binary with cargo-xwin; CI verifies its
  machine type/subsystem and runs the actual artifact through the OpenAI-compatible smoke turn. GUI
  sessions use the normal `PI_DIR/web-data` location instead of a Tauri-specific path. The GUI honors
  `PORT`/`PI_WEB_PORT` and navigates to that same port. Node release archives no longer duplicate
  `stop.mjs`, `lib/server-info.mjs`, or `package-lock.json`. GUI archives no longer ship the standalone
  Bun CLI or `photon_rs_bg.wasm` next to the GUI binary (both are embedded in it and extracted to the
  per-user app-data directory on launch, and retired-era sidecars such as `node.exe` are cleaned up
  there on startup). The WebView now always navigates via loopback — a wildcard `HOST` such as
  `0.0.0.0` made the GUI hang on "Starting pi web…" (Chromium refuses `http://0.0.0.0/`) — and a
  sidecar that exits or fails to become ready now shows the error in the window instead of spinning
  forever.
- Bun/GUI archives use a self-contained fake `pi-ai` for external `.pi/extensions`: `Type` is bundled
  by esbuild, so even `typebox` is absent from `runtime/node_modules`. CI also generates the OpenAI
  client with esbuild (no vendored file) and minifies/tree-shakes all bundled packages. Smoke verifies
  the reduced package set and an importing extension plus a mock provider turn.
  PID metadata accepts the known standalone executables without weakening forced-kill checks.
- The public-HTTPS SSRF probe accepts upstream 403 responses (GitHub bot/rate limiting) as proof of
  connectivity instead of failing CI; private/loopback bypass assertions remain strict.
- Standalone `.env` loading now covers the executable and launch directories plus `PI_WEB_ENV_FILE`,
  UTF-8 BOM and UTF-16LE/BE files (including Windows Notepad output), and optional `export` lines.
  The native Windows/Linux smoke tests read the listener, workspace, data root and token from a
  UTF-16LE file; Windows also exercises the explicit path variable. A configured workspace is created
  when absent instead of crashing `realpathSync`. The GUI no longer overwrites configured
  directories/backends with its defaults. GUI archives include the README, `.env.example`, and docs.
- Chat titles now travel from the sticky server metadata through cold hydration and state frames, so
  tail-first display and compaction no longer rename a session from whichever turn is visible.
- Thinking effort selectors honor `thinkingLevelMap` from `models.json`: `null` hides an entry,
  `xhigh`/`max` are opt-in, and an absent map preserves the web UI's existing six choices. Restores
  and model changes clamp unsupported levels. Regression suite: `test:effort`.

## 2026-12-12 — operational hardening + model fixes

### Google Gemini works again
- Google is served through its documented OpenAI-compatible endpoint
  (`generativelanguage.googleapis.com/v1beta/openai`); the intentional `@google/genai` stub is
  never constructed. `store` is omitted (Google rejects it with 400).
- Tool-using turns route through native `generateContent` so `thoughtSignature` is preserved —
  previously Gemini 3.x died with `Function call is missing a thought_signature … functionCall parts`.
  Legacy unsigned calls from before this fix use Google's documented `skip_thought_signature_validator`.
- Duplicate `models/`-prefixed catalog entries are normalized; the picker no longer lists every
  model twice.
- Verified live: `gemini-3.5-flash-lite` over OpenAI-compat, and a signed two-turn tool loop.

### Retry that actually retries
- Fresh hubs now auto-retry without any client attach (REST prompts and subagent children had no
  WS session to push settings through — their 503s silently never retried).
- Schedule: 5 attempts, waits **3s → 6s → 9s → 10s → 30s** (+10–20% jitter); `Retry-After` honored
  up to 5 min; NVIDIA `queue max_wait_ms` is treated as an admission cap (skip the 3s hop), not as a
  sleep hint. `PI_WEB_LLM_CONCURRENCY` (default 2) caps in-flight LLM calls globally.
- Both failure shapes are classified retryable now: `stopReason === "error"` OR a bare `errorMessage`.
- Dispatch failures are rescheduled instead of silently ending the chain.

### Safer shutdown & saner ops
- `npm run stop` (loopback-only, token-required `POST /api/server/shutdown`); `--force` verifies the PID
  record + process identity before `taskkill /T /F`. Boot prints PID, stop command and log path.
- Boot-time warning for `models.json` is printed once per changed file version, not per refresh.
- Discovery keeps last-known-good model lists across 500s/empty/shorter `/models` responses.

### Misc
- `github-copilot` blocked by default (`PI_WEB_BLOCKED_PROVIDERS`) — colliding model ids resolved
  deterministically to the provider that actually has a key.
- New **read_img** tool: downscales images server-side (photon-node WASM) so an 800 KB photo costs
  ~2k tokens, not ~120k; `read_file` refuses raw images.
- Settings → API keys now writes `.pi/auth.json` atomically (token-required), so a key typed in the
  UI immediately enables the provider; a **remove** button drops it again.
- CI runs on Node 24 + 25. The release now publishes four server packages (Node + Bun for Linux/
  Windows), plus the two optional Tauri desktop shells on main/manual builds.
- `PI_WEB_TOOLS` (allowlist) is documented in `.env.example`: list the tool names to enable; omit
  one to disable it. Omitting `subagent` removes the whole peer path (including arena.ai peers);
  `PI_WEB_PEERS=off` does the same one switch for all peers.
- `engines` now requires Node ≥ 24 (24 and 25 are the only tested/supported versions).
- Retry button now shows on user-stopped runs too (previously hidden for `stopReason: "aborted"`);
  the server has always been able to retry an aborted tail (`_dropFailedTail`), only the UI hid it.
