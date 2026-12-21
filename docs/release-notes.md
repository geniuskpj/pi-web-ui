# Release notes — pi-web-ui
Updated 2026-12-21

[comparison-original]: # "원본은 편집 메모 없이 릴리스 본문만 담고 있지만, 배포와 데스크톱 설명이 길어 훑어보기 어렵습니다."
[comparison-rewrite]: # "개정본은 제목 바로 아래에 업데이트 날짜를 표시하지만, 날짜가 붙은 소제목과 중복 설명은 그대로입니다."

## How releases work

- Pushes to `main` or `master` trigger `.github/workflows/ci.yml`.
- All four CI jobs must pass: Ubuntu and Windows, each on Node 24 and 25.
- Each release contains four server archives. Main-branch and manual builds also attach two Tauri desktop packages, for six artifacts total.
- Node and Bun server archives bundle their dependencies. They do not ship a production `node_modules` directory.
- `softprops/action-gh-release` uses this file as `body_path`. GitHub appends the generated **What's Changed** list from merged PRs and pushed commits.
- Update this file when cutting a release. Previous release bodies remain in GitHub Releases.

```text
Push to main or master
  -> All Ubuntu and Windows jobs pass on Node 24 and 25
  -> GitHub Release: build-<run_number>
       + Four server archives
       + Two desktop packages on main-branch or manual builds
```

| Package | Platform | Artifact | Requirement |
| --- | --- | --- | --- |
| Node server | Linux / macOS | `pi-web-ui.tar.gz` | Node 24 or 25 |
| Node server | Windows | `pi-web-ui-windows.zip` | Node 24 or 25 |
| Standalone Bun server | Linux x64 | `pi-web-ui-bun-linux-x64.tar.gz` | No separate runtime |
| Standalone Bun server | Windows x64 | `pi-web-ui-bun-windows-x64.zip` | No separate runtime |
| Tauri desktop | Linux | Linux desktop package | WebKitGTK 4.1 |
| Tauri desktop | Windows | Windows desktop package | WebView2 |

## Install

### Node server

- Extract the archive and run `npm start` from `pi-web-ui`. The archive is prebuilt; skip `npm install`.
- Copy `.env.example` to `.env` only if you want to override defaults. `PI_DIR` defaults to `~/.pi`.
- The `engines` field requires Node ≥ 24. Only Node 24 and 25 are tested and supported.

Linux or macOS:

```bash
tar -xzf pi-web-ui.tar.gz
cd pi-web-ui
npm start
```

Windows PowerShell:

```powershell
Expand-Archive pi-web-ui-windows.zip
Set-Location pi-web-ui
npm start
```

On Windows, **Extract All** also works.

### Standalone Bun server and desktop

- Unpack the archive and run the executable. No separate Node, Bun, or Rust installation is needed.
- For the standalone Bun server, keep `photon_rs_bg.wasm` beside the executable. The archive already uses this layout.
- For the desktop app, install the WebView dependency listed in the table above.
- See [`binaries.md`](binaries.md) for packaging and setup details.

## Standalone packaging

### Server and desktop archives

- Standalone servers use Bun 1.4.4. They embed the UI and session worker. CI smoke-tests clean deployments.
- GitHub Actions builds the optional Tauri shells. The desktop app embeds Bun for a smaller memory footprint than Node.
- Bun bundles the desktop server and worker. esbuild bundles the OpenAI client, so provider code is not duplicated on disk.
- Ubuntu cross-builds the Windows PE64 desktop binary with `cargo-xwin`. CI verifies its machine type and subsystem, then runs an OpenAI-compatible smoke turn against the built artifact.
- Node archives avoid duplicate copies of `stop.mjs`, `lib/server-info.mjs`, and `package-lock.json`.
- Desktop archives include `README.md`, `.env.example`, and the docs. The desktop binary embeds the Bun CLI and `photon_rs_bg.wasm` instead of shipping them as adjacent files. It extracts both to per-user app data at launch and cleans up obsolete sidecars there.

### Extensions and bundled dependencies

- Bun and desktop archives provide a self-contained `pi-ai` shim for external `.pi/extensions`. esbuild bundles `Type`, so `runtime/node_modules` does not need `typebox`.
- CI generates the OpenAI client with esbuild rather than vendoring it. It minifies and tree-shakes all bundled packages.
- Smoke tests check the reduced package set, an extension import, and a mock provider turn.

### Configuration and startup

- Standalone builds look for `.env` in the executable and launch directories. `PI_WEB_ENV_FILE` can point to an explicit file.
- The loader supports optional `export` lines, UTF-8 with a BOM, and UTF-16LE/BE, including Windows Notepad output.
- Native Linux and Windows smoke tests read listener, workspace, data-root, and token settings from a UTF-16LE file. Windows also tests `PI_WEB_ENV_FILE`.
- Startup creates a missing configured workspace before resolving it with `realpathSync`. The desktop app respects configured directories and backends.
- Desktop sessions use `PI_DIR/web-data`. The WebView uses the port selected by `PORT` or `PI_WEB_PORT`.
- The WebView always connects through loopback, even when `HOST` is `0.0.0.0`. If the server process exits or fails to become ready, the window shows the error.

## Chat titles and thinking effort

- Server title metadata reaches the UI during cold hydration and in state frames. Tail-first display and compaction no longer rename a session based on the visible turn.
- The effort selector reads `thinkingLevelMap` from `models.json`.

| `thinkingLevelMap` setting | Behavior |
| --- | --- |
| Entry set to `null` | Hides that option |
| `xhigh` or `max` enabled | Shows the opted-in option |
| Map absent | Keeps the six existing web UI choices |

- Session restores and model changes clamp unsupported effort levels. Regression suite: `npm run test:effort`.

## Providers and model discovery

### Google Gemini

- Standard turns use Google's OpenAI-compatible endpoint: `generativelanguage.googleapis.com/v1beta/openai`. The intentional `@google/genai` stub is not instantiated.
- Requests omit `store` because Google rejects it with HTTP 400.
- Tool turns use native `generateContent` to preserve `thoughtSignature`. Unsigned calls in older sessions use Google's documented `skip_thought_signature_validator` compatibility option.
- The model picker normalizes `models/` prefixes so duplicate catalog entries appear only once.
- Live checks covered `gemini-3.5-flash-lite` through the OpenAI-compatible endpoint and a signed two-turn tool loop.

### Provider selection and credentials

- `PI_WEB_BLOCKED_PROVIDERS` blocks `github-copilot` by default. If model IDs collide, selection deterministically favors the provider with a configured key.
- **Settings → API keys** writes `.pi/auth.json` atomically and requires a token. Saving a key enables its provider immediately. **Remove** deletes the key.
- Discovery keeps the last known good model list when `/models` returns HTTP 500, an empty list, or a shorter list.

## Retries and concurrency

- New session hubs retry even without a WebSocket client. This covers REST prompts and subagent runs.
- Either `stopReason === "error"` or a standalone `errorMessage` can trigger retry handling. Dispatch failures are rescheduled.
- The UI shows **Retry** for user-stopped runs (`stopReason: "aborted"`). The server uses `_dropFailedTail` to retry the aborted tail.

| Setting | Behavior |
| --- | --- |
| Retry schedule | Five retry attempts: 3 s → 6 s → 9 s → 10 s → 30 s, with 10–20% jitter |
| `Retry-After` | Honored up to 5 minutes |
| NVIDIA `queue max_wait_ms` | Treated as an admission cap, not a delay; skips the 3-second wait |
| `PI_WEB_LLM_CONCURRENCY` | Caps in-flight LLM calls across the server; defaults to 2 |

## Operations and safeguards

- Startup prints the PID, stop command, and log path.
- `npm run stop` calls `POST /api/server/shutdown`. The endpoint accepts only loopback requests and requires a token.
- On Windows, `--force` checks the PID record and process identity before running `taskkill /T /F`. PID metadata recognizes known standalone executables without relaxing those checks.
- The startup warning for `models.json` appears once per changed file version, not on every refresh.
- The public HTTPS SSRF probe accepts upstream HTTP 403 as evidence of connectivity, including GitHub bot or rate-limit responses. Assertions that private and loopback targets remain blocked are unchanged.

## Tools and peers

- `read_img` downsizes images server-side using photon-node WASM. In the reported example, an 800 KB photo used about 2,000 tokens instead of about 120,000. `read_file` refuses raw images.
- `.env.example` documents `PI_WEB_TOOLS`. List the tools you want to enable; omit a tool to disable it.
- Omitting `subagent` disables all peer paths, including arena.ai peers. `PI_WEB_PEERS=off` also disables all peers.
