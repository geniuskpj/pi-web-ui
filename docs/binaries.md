# Standalone binaries and desktop WebView

## Release artifacts

Every green push to `main`/`master` publishes four server packages. Main-branch and manual CI builds
also produce two desktop shells. All six files are attached to the same `build-<run>` release when
their jobs succeed.

| Artifact | Runtime | Contents |
|---|---|---|
| `pi-web-ui.tar.gz` | Node on Linux/macOS | bundled server/worker, UI, Type-only extension shim, docs; no full `node_modules` |
| `pi-web-ui-windows.zip` | Node on Windows | bundled server/worker, UI, Type-only extension shim, docs; no full `node_modules` |
| `pi-web-ui-bun-linux-x64.tar.gz` | Bun, Linux x64 | standalone server + session worker + embedded UI, photon WASM, Type-only extension shim, docs |
| `pi-web-ui-bun-windows-x64.zip` | Bun, Windows x64 | standalone server + session worker + embedded UI, photon WASM, Type-only extension shim, docs |
| `pi-web-ui-gui-linux-x64.tar.gz` | Tauri/WebKitGTK + Bun | desktop WebView, Bun server/worker embedded in the executable (plus photon WASM), Type-only extension shim, docs |
| `pi-web-ui-gui-windows-x64.zip` | Tauri/WebView2 + Bun | desktop WebView, Bun server/worker embedded in the executable (plus photon WASM), Type-only extension shim, docs |

The GUI job is deliberately skipped on pull requests. The two Bun server jobs run on PRs too and
smoke-test a clean deployment before publishing anything.

## Bun server

Bun 1.4.4 is the pinned compiler in CI. Locally, install it on `PATH`, then run:

```bash
npm ci
npm run build
npm run build:bun -- --target windows-x64  # or linux-x64
```

Output goes to `release/bun-<target>/`. Unpack a release archive and run `pi-web-ui[.exe]` directly;
Node, Bun, Rust and `node_modules` are not required on the target machine. Keep
`photon_rs_bg.wasm` beside the executable (the Bun archive already has that layout; the GUI extracts its embedded copy next to the sidecar on first run).

- `public/` and both JS entrypoints (`server.mjs`, `session-worker.mjs`) are embedded.
- `runtime/node_modules` is deliberately tiny: a fake `@earendil-works/pi-ai` compatibility package
  with `Type` bundled directly into it by esbuild—no separate `typebox` directory. Current extensions
  need schema builders, not the OpenAI client or full pi-ai/agent-core packages. The real provider code
  remains inside the server bundle. The loader links this self-contained shim into
  `ext-loader/node_modules`; `PI_WEB_RUNTIME_MODULES` can point at a fuller resolver tree if an
  extension needs more APIs.
- Runtime data defaults to `~/.pi/web-data` instead of the read-only embedded filesystem. Override it
  with `PI_WEB_DATA_DIR` as usual.
- An optional `.env` is read from beside the executable or the launch directory. Set
  `PI_WEB_ENV_FILE=/path/to/.env` for an explicit location. `PI_DIR`, `PI_WS`, `PORT`, `HOST`, and
  all other existing settings keep their normal meanings.
- Stop with Ctrl+C/SIGTERM or the authenticated `POST /api/server/shutdown` endpoint. `npm run stop`
  is only for the Node package.
- CI's `scripts/smoke-bun-binary.mjs` copies the artifact to a clean temporary directory, loads the
  listener/workspace/data root/token from `.env`, and checks health, embedded HTML/JS, the
  worker-backed session store, and graceful shutdown.

## Desktop WebView

The Tauri shell has no frontend framework or second application to maintain. It starts the **Bun**
sidecar on a random loopback port and navigates one native WebView to it. CI compiles the server and
worker with Bun (minify + tree-shaking), and also generates the OpenAI client with esbuild (no vendored
`openai.mjs`). All imported JS dependencies (pi-ai, Hono, undici, ws, etc.) are bundled—there is no
second full provider runtime. Only non-JS assets and the self-contained extension shim remain external.
The Bun executable and `photon_rs_bg.wasm` are embedded with Rust `include_bytes!` and extracted to the
per-user application-data directory on launch (photon reads its WASM from disk beside the executable).
Stale sidecars from retired layouts (e.g. the Node-era `node.exe`) are deleted from that directory on
startup. Closing the window terminates the sidecar. Bun also keeps a smaller memory footprint
than the Node sidecar. The WebView always navigates to the loopback address: a wildcard `HOST`
(`0.0.0.0`/`::`) is valid for the sidecar's listener but is not a navigable address, so the GUI probes
and loads `127.0.0.1` (or `[::1]`) while the sidecar still binds whatever `HOST` the .env sets. If the
sidecar exits before it is ready, or does not come up within 30 seconds, the window shows the error
instead of spinning on the splash forever.

User requirements:

- **Windows:** WebView2 (already present on normal Windows 10/11 installations).
- **Linux:** WebKitGTK 4.1 and its GTK runtime libraries. The raw Linux binary is not an AppImage;
  install your distribution's WebKitGTK package if it is not already present.

Sessions and runtime data use the normal standalone default, `PI_DIR/web-data` (or an explicit
`PI_WEB_DATA_DIR`)—not a Tauri-specific directory. Only the extracted server and photon WASM live in
the GUI's application-data `runtime/`. The GUI points `PI_WEB_RUNTIME_MODULES` at the archive's
`runtime/node_modules`, and the extension smoke test registers an importing tool on both OSes.

Configuration: copy `.env.example` to `.env` beside the desktop executable, or place `.env` in the
per-user application-data directory (the parent of `runtime/`). The per-user file wins and is passed
through `PI_WEB_ENV_FILE`. UTF-8 (with/without BOM) and UTF-16LE/BE are accepted. The GUI chooses a
free loopback port only when `PORT`/`PI_WEB_PORT` is absent or invalid; a valid configured port is used
for both the listener and WebView URL. `HOST`/`PI_WEB_HOST` defaults to `127.0.0.1`.
`PI_WEB_TERM_BRIDGE` is only a default when the file does not set it. Other directory settings use the
server's normal `PI_DIR`-based defaults unless the file sets them. `PI_WEB_PACKAGED=1` selects the same
standalone paths as Bun.
Boot logs name the selected config file. GUI archives include `README.md`, `.env.example`, the minimal
`runtime/node_modules`, and `docs/` — never the standalone Bun CLI or `photon_rs_bg.wasm` (both are
embedded in the GUI executable; the CLI is extracted at first run), and never Node/binaries from the
retired Node sidecar.

The GUI uses the same Bun artifact as `npm run build:bun -- --target <target>`; there is no separate
Node sidecar build. CI runs the actual compiled artifact through the standalone smoke, covering `.env`,
the worker, an external extension, and a real mock OpenAI-compatible assistant turn.

No local Rust installation is needed to produce the GUI: `.github/workflows/ci.yml` uses ONE Ubuntu
builder for both targets. Linux builds natively with `cargo build --target x86_64-unknown-linux-gnu`;
Windows cross-builds through Tauri's documented `cargo-xwin` + LLVM/LLD path with
`cargo xwin build --target x86_64-pc-windows-msvc`. CI also checks the resulting file's PE32+ machine
type and Windows GUI subsystem. GUI sources and their required PNG/ICO icons live in `gui/src-tauri/`;
the tiny loading page is `gui/ui/index.html`.

## Why photon is beside, not inside, the Bun server

`@silvia-odwyer/photon-node` reads `photon_rs_bg.wasm` from disk. This mirrors upstream
pi-coding-agent's own binary layout and keeps JPEG/PNG/WebP/GIF resizing functional. The GUI embeds
that file too and places it beside its extracted server automatically.
