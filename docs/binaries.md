# Standalone binaries and desktop WebView
Updated 2026-12-21

<!--
원본은 설정 우선순위, 시작 실패 처리, CI 검증 범위를 더 정확히 설명합니다.
정리본은 업데이트 날짜를 표시하고, 중복 설명과 이전 배포 방식에 관한 기록을 덜어 읽기 쉽습니다.
-->

## Release artifacts

- A successful push to `main` publishes four server packages.
- Main-branch and manual CI builds also produce two desktop archives. Pull requests skip the desktop job but run both Bun server smoke tests.
- Successful jobs attach their archives to the same `build-<run>` release.

| Archive | Runtime | Contents |
|---|---|---|
| `pi-web-ui.tar.gz` | Node on Linux/macOS | Bundled server and worker, UI, Type-only extension shim, docs; no full `node_modules` tree |
| `pi-web-ui-windows.zip` | Node on Windows | Bundled server and worker, UI, Type-only extension shim, docs; no full `node_modules` tree |
| `pi-web-ui-bun-linux-x64.tar.gz` | Bun standalone, Linux x64 | Server and worker executable with embedded UI, adjacent photon WASM, Type-only extension shim, docs |
| `pi-web-ui-bun-windows-x64.zip` | Bun standalone, Windows x64 | Server and worker executable with embedded UI, adjacent photon WASM, Type-only extension shim, docs |
| `pi-web-ui-gui-linux-x64.tar.gz` | Tauri with WebKitGTK, Linux x64 | Desktop executable with embedded Bun sidecar and photon WASM, Type-only extension shim, docs |
| `pi-web-ui-gui-windows-x64.zip` | Tauri with WebView2, Windows x64 | Desktop executable with embedded Bun sidecar and photon WASM, Type-only extension shim, docs |

## Bun server

### Build and run

- CI pins Bun `1.4.4`. Install it on `PATH` for local builds.
- Build for `windows-x64` or `linux-x64`:

```bash
npm ci
npm run build
npm run build:bun -- --target windows-x64
```

- Find the build in `release/bun-<target>/`.
- Unpack the archive and run `pi-web-ui` on Linux or `pi-web-ui.exe` on Windows.
- The target machine does not need Node, Bun, Rust, or a full `node_modules` tree. Keep `photon_rs_bg.wasm` beside the executable; the archive already has this layout.
- Stop with Ctrl+C, SIGTERM, or an authenticated `POST /api/server/shutdown`. `npm run stop` applies only to the Node package.

### Runtime files and settings

| Item | Behavior |
|---|---|
| `public/`, `server.mjs`, `session-worker.mjs` | Embedded in the executable. |
| `runtime/node_modules` | Contains a self-contained `@earendil-works/pi-ai` compatibility package. esbuild bundles `Type` into the shim, so no separate `typebox` directory is needed. |
| `ext-loader/node_modules` | The extension loader links the shim here. Set `PI_WEB_RUNTIME_MODULES` to a fuller resolver tree if an extension needs more APIs. |
| Runtime data | Uses `PI_DIR/web-data` (`~/.pi/web-data` with the default `PI_DIR`), outside the read-only embedded filesystem. Set `PI_WEB_DATA_DIR` to override it. |
| `.env` | Optional. Place it next to the executable or in the launch directory. Set `PI_WEB_ENV_FILE=/path/to/.env` to select a file explicitly. |

- The shim provides schema builders. It does not ship the OpenAI client or the full pi-ai or agent-core packages.
- Provider code stays in the server bundle.
- `PI_DIR`, `PI_WS`, `PORT`, `HOST`, and other server settings keep their usual meanings.

### Smoke test

- CI runs `scripts/smoke-bun-binary.mjs` against the compiled artifact in a clean temporary directory before publishing.
- The script reads the listener settings, workspace, data root, and token from `.env`.
- It checks health, embedded HTML and JavaScript, the worker-backed session store, and graceful shutdown.

## Desktop WebView

### Requirements

| Platform | Required runtime |
|---|---|
| Windows | WebView2, typically present on Windows 10 and 11. |
| Linux | WebKitGTK 4.1 and its GTK runtime libraries. The binary is not an AppImage; install your distribution’s WebKitGTK package if needed. |

### Startup and shutdown

```text
Launch Tauri shell
  -> Select .env and resolve the port
  -> Extract the Bun sidecar and photon WASM
  -> Start the sidecar and probe it over loopback
       Ready                         -> Load the UI in one native WebView
       Early exit or 30 s timeout    -> Show an error in the window

Close the window -> Stop the sidecar
```

- The shell uses the bundled server UI. There is no separate frontend application or framework.
- The sidecar binds to the configured host. The WebView always probes and loads `127.0.0.1` or `[::1]`, even when the sidecar binds to `0.0.0.0` or `::`.

### Configuration

- Copy `.env.example` to `.env` next to the desktop executable, or put `.env` in the per-user application-data directory, one level above `runtime/`.
- The per-user file takes precedence. The shell passes the selected path through `PI_WEB_ENV_FILE` and names it in the boot logs.
- Accepted encodings: UTF-8 with or without a BOM, UTF-16LE, and UTF-16BE.

| Setting | Desktop behavior |
|---|---|
| `PORT` / `PI_WEB_PORT` | A valid configured port is used for both the listener and WebView URL. If absent or invalid, the shell picks a free loopback port. |
| `HOST` / `PI_WEB_HOST` | Defaults to `127.0.0.1`. Changing the bind address does not change the WebView’s use of loopback. |
| `PI_WEB_TERM_BRIDGE` | The shell supplies a default only if `.env` does not set it. |
| `PI_WEB_PACKAGED=1` | Selects the same standalone paths as the Bun server. |
| `PI_WEB_DATA_DIR` | Overrides `PI_DIR/web-data` for sessions and runtime data. Other directory settings keep their normal `PI_DIR`-based defaults unless set in `.env`. |
| `PI_WEB_RUNTIME_MODULES` | The shell points it at the archive’s `runtime/node_modules` for extension imports. |

### Package layout

| Location | Contents |
|---|---|
| Desktop archive | Desktop executable, `README.md`, `.env.example`, minimal `runtime/node_modules`, and `docs/`. |
| Inside the desktop executable | Bun sidecar and `photon_rs_bg.wasm`, embedded with Rust’s `include_bytes!`. Neither ships as a separate file in the desktop archive. Node is not included. |
| Per-user application-data `runtime/` | Extracted sidecar and adjacent WASM. The shell removes stale sidecar files on startup. Sessions and other runtime data do not live here. |

### Build and CI checks

- The GUI embeds the same artifact produced by `npm run build:bun -- --target <target>`. It has no separate Node sidecar build.
- Bun minifies and tree-shakes the server and worker. Imported JavaScript dependencies, including pi-ai, Hono, undici, and ws, are bundled.
- CI generates the OpenAI client with esbuild rather than shipping a vendored `openai.mjs`. The sidecar needs no second provider runtime. Only non-JavaScript assets and the self-contained extension shim remain external to the JavaScript bundle.
- `.github/workflows/ci.yml` builds both desktop targets on one Ubuntu runner. No local Rust installation is needed to obtain the CI-built archives.

| Target | CI build | Additional checks |
|---|---|---|
| Linux x64 | `cargo build --target x86_64-unknown-linux-gnu` | Native Linux build. |
| Windows x64 | `cargo xwin build --target x86_64-pc-windows-msvc` | Cross-builds via Tauri’s `cargo-xwin` and LLVM/LLD setup. CI checks the PE32+ machine type and Windows GUI subsystem. |

- CI runs the standalone smoke test on the compiled Bun artifact. It covers `.env`, the worker, an external extension, and an assistant turn against a mock OpenAI-compatible endpoint.
- On both operating systems, the extension smoke test registers a tool that imports from the shim.
- Tauri sources and the required PNG/ICO icons live in `gui/src-tauri/`. The loading page is `gui/ui/index.html`.

## Why photon is beside, not inside, the Bun server

- `@silvia-odwyer/photon-node` reads `photon_rs_bg.wasm` from disk next to the server executable.
- This matches upstream pi-coding-agent’s binary layout and keeps JPEG, PNG, WebP, and GIF resizing working.
- The Bun archive ships the WASM in that location. The desktop shell puts it there when it extracts the sidecar.
