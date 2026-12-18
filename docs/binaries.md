# Standalone binaries and desktop WebView

## Release artifacts

Every green push to `main`/`master` publishes four server packages. Main-branch and manual CI builds
also produce two desktop shells. All six files are attached to the same `build-<run>` release when
their jobs succeed.

| Artifact | Runtime | Contents |
|---|---|---|
| `pi-web-ui.tar.gz` | Node on Linux/macOS | built UI, server, production `node_modules` |
| `pi-web-ui-windows.zip` | Node on Windows | built UI, server, production `node_modules` |
| `pi-web-ui-bun-linux-x64.tar.gz` | Bun, Linux x64 | standalone server + session worker + embedded UI, `photon_rs_bg.wasm`, docs |
| `pi-web-ui-bun-windows-x64.zip` | Bun, Windows x64 | standalone server + session worker + embedded UI, `photon_rs_bg.wasm`, docs |
| `pi-web-ui-gui-linux-x64.tar.gz` | Tauri/WebKitGTK | desktop WebView with the Bun server and photon WASM embedded, README + docs |
| `pi-web-ui-gui-windows-x64.zip` | Tauri/WebView2 | desktop WebView with the Bun server and photon WASM embedded, README + docs |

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
`photon_rs_bg.wasm` beside the executable (the archive already has that layout).

- `public/` and both JS entrypoints (`server.mjs`, `session-worker.mjs`) are embedded.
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

The Tauri shell has no frontend framework or second application to maintain. It starts the same Bun
server on a random loopback port and navigates one native WebView to it. The server binary and photon
WASM are compiled into the desktop executable with Rust `include_bytes!`, then extracted to the
per-user application-data directory on launch. Closing the window terminates the sidecar.

User requirements:

- **Windows:** WebView2 (already present on normal Windows 10/11 installations).
- **Linux:** WebKitGTK 4.1 and its GTK runtime libraries. The raw Linux binary is not an AppImage;
  install your distribution's WebKitGTK package if it is not already present.

Configuration: copy `.env.example` to `.env` beside the desktop executable, or place `.env` in the
per-user application-data directory (the parent of `runtime/`, `pi/`, `workspace/`, and `data/`).
The per-user file wins and is passed through `PI_WEB_ENV_FILE`. UTF-8 (with/without BOM) and
UTF-16LE/BE are accepted. GUI host/port are managed by the shell so the window can use a free loopback
port; `PI_DIR`, `PI_WS`, `PI_WEB_DATA_DIR`, and `PI_WEB_TERM_BRIDGE` are only defaults when the file
does not set them. Boot logs name the selected config file. GUI archives include `README.md`,
`.env.example`, and `docs/`.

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
