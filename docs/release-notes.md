# Release notes — pi-web-ui

> How releases work: on every push to `main`/`master`, once all CI matrix jobs (Ubuntu + Windows ×
> Node 24/25) are green, `.github/workflows/ci.yml` builds `public/` in a two-leg release job and
> attaches **two** archives to the GitHub Release tagged `build-<run_number>`:
> `pi-web-ui.tar.gz` (Linux/macOS) and `pi-web-ui-windows.zip` (Windows). Both contain the built
> bundle, the Node server runtime and production `node_modules`. `softprops/action-gh-release` fills
> the body with this file (`body_path`) **plus** GitHub's auto-generated "What's Changed" list from
> merged PRs / pushed commits. Edit this file when a release is cut; the body of the previous
> release stays in the GitHub Releases tab.

Install:

```bash
# Linux/macOS
tar -xzf pi-web-ui.tar.gz && cd pi-web-ui
# Windows (PowerShell)
Expand-Archive pi-web-ui-windows.zip; cd pi-web-ui   # or right-click → Extract All

cp .env.example .env       # optional — every value has a default; PI_DIR defaults to ~/.pi
npm start                  # build is already in the archive; no npm install needed
```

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
- CI runs on Node 24 + 25; release job publishes **two** archives — `pi-web-ui.tar.gz` (Linux/macOS)
  and `pi-web-ui-windows.zip` (Windows) — UI + server + production `node_modules` — to a GitHub
  Release on every green push to `main`.
- `PI_WEB_DISABLED_TOOLS`: comma-separated tool names to hide entirely — built-ins, extension tools
  and the `subagent` tool (e.g. `PI_WEB_DISABLED_TOOLS=bash,fetch`). The special name `arena` also
  disables arena.ai as a peer backend. Applied after the `PI_WEB_TOOLS` allowlist. Lets a locked-down
  machine (e.g. no arena access) opt out cleanly instead of failing at call time.
- `engines` now requires Node ≥ 24 (24 and 25 are the only tested/supported versions).
- Retry button now shows on user-stopped runs too (previously hidden for `stopReason: "aborted"`);
  the server has always been able to retry an aborted tail (`_dropFailedTail`), only the UI hid it.

## Recently committed (not yet in a tagged release)

The two most recent features — committed on `main` but ahead of the latest
`build-*` tag — are:

- **peer wall-clock extension** (`edcf9bf`) — a running peer warns at T-60s, escalates to
  "reached the deadline, still running" with a 60s response window, and extends +10 minutes only
  when `subagent({action:"extend"})` or the UI "+10m" button is used. Unanswered peers still time out;
  tracked via `timeoutExtensions`. Tests: `tests/peer-supervisor.test.mjs`, `tests/subagent.test.mjs`.
- **collapsed file attachments** (`88bf8d6`) — text files attached to a prompt render as closed
  `<details>` blocks (chevron + icon + line count); clicking the path opens the file in the
  workspace file viewer. The wire format sent to the model is unchanged.
  Tests: `tests/file-attachments.test.mjs`.

Both ship the next time CI builds `main` (see above). Nothing remains uncommitted.
