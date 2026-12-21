# Terminal — terminal-hub.mjs + src/ui/terminal.tsx

Updated 2026-12-21

<!--
원본은 Origin 허용 목록, 관련 문서 링크, 브리지 진단 근거를 더 충실히 담았습니다.
개정본은 업데이트 날짜를 분리하고 변경 이력을 줄였습니다. 개선본은 두 장점을 살리고 긴 설명을 짧은 목록, 표, 흐름도로 정리했습니다.
-->

## Files and references

| Path | Role |
|---|---|
| `terminal-hub.mjs` | WebSocket terminal hub, shell sessions, and bridge selection. |
| `src/ui/terminal.tsx` | Terminal dock, input handling, and output rendering. |
| `src/ui/wterm-loader.ts` | Loads the terminal emulator. |
| `vendor-wterm.mjs` | Regenerates the vendored emulator. |
| `public/vendor/wterm/` | Prebuilt emulator assets served at `/vendor/wterm/`. |
| `data/term-shell.rc` | Generated Bash startup configuration. |
| `data/bin/script/script.exe` | Published copy of the provisioned MSYS bridge. |
| `tests/term-pty.test.mjs` | PTY regression suite. |

See also: [architecture.md](architecture.md) for the trust model, [server.md](server.md) for upgrade gating and the exec bridge, and [client.md](client.md) for the chat-side command bridge.

## Tiers and bridge selection

No `node-pty` or native builds are required. At spawn, `terminal-hub.mjs` → `pickBridge()` returns the first working bridge and its kind.

```text
Shell spawn
  |
  +-- Pipes forced? -- yes --> Bash over pipes
  |
  no
  |
  +-- script probe passes? -- yes --> Bash on MSYS PTY
  |
  no
  |
  +-- conhost probe passes? -- yes --> Bash on Windows ConPTY
  |
  no
  |
  +-------------------------------> Bash over pipes

Either PTY bridge exits non-zero within 4 s
  --> Retry once over pipes
```

| Tier | Bridge | What Bash sees |
|---|---|---|
| `pty` (preferred) | MSYS2 util-linux `script.exe` | A real `/dev/ptyN`. Nano and Vim pass `isatty`. ONLCR, echo, Ctrl+C, and job control are PTY-native. |
| `pty` | `conhost.exe --headless <bash> --noprofile [--rcfile rc] -i` | A Windows console. `isatty(stdin)` succeeds, `stty size` works, nano and Vim render, and OSC 133/7 pass through. |
| `pipes` | `bash --noprofile --rcfile <generated rc> -i` | Plain pipes. Readline still echoes input, renders the prompt, redraws history, and handles Ctrl+C in a raw VT stream. No job control. Native console programs see pipes. |

- `script.exe` provides an MSYS tty with job control and `WINCH` handling. The dock does not resize the running grid. Both PTY bridges use the spawn dimensions; ConPTY receives `--width` and `--height`. The pipes grid is also fixed.
- ConPTY keeps the hub's stdio on plain pipes. It needs no download, native module, or console in the server process. It uses the same sessions and protocol as `script.exe`.
- ConPTY can still work when MSYS cannot allocate a PTY, including when `/dev/ptmx` reports `Too many open files` even with a console.
- Winpty is not used. In headless mode its resize poll can read `0×0` from a pipe and call `winpty_set_size(0,0)`, triggering the assertion at `winpty.cc:924`.
- The one-time startup fallback uses `PTY_FALLBACK_MS` (4 s) and `fallbackTried`. A session started on pipes can use a PTY on a later respawn.

### Pipes compatibility

- `terminal-hub.mjs` → `onlcr()` adds the missing ONLCR conversion. It carries state across chunk boundaries and leaves lone `\r` bytes untouched.
- `terminal-hub.mjs` → `shellEnv()` recreates the `git-bash.exe` login environment:

  | Setting | Value or behavior |
  |---|---|
  | `PATH` | Prepends Git's `usr/bin`, `mingw64/bin`, and `bin`. Does not prepend Node's directory if it is the workspace root. |
  | `HOME`, `SHELL` | Sets `HOME` and `SHELL=/usr/bin/bash`. |
  | `MSYSTEM` | Sets `MINGW64` and the matching prefix, carch, and chost. |
  | `TERM` | `xterm-256color`. |
  | Grid | Sets `COLUMNS` and `LINES`, plus `PI_TERM_COLS` and `PI_TERM_LINES` for the startup rc. |

## Bridge capability checks

A bridge must provide terminal stdin to the exact Bash executable it will drive. A valid PE header and file size do not prove this. A bridge linked to a different MSYS runtime can fail to allocate a PTY. On pipes, nano and Vim may report `standard input is not a terminal`.

- **`terminal-hub.mjs` → `bridgeProbe(exe, bashPath)`** runs `exe -q -f -e -c "<bash> -c 'test -t 0'" /dev/null`. It requires exit status `0`. The `-e` (`--return`) flag makes `script` propagate the shell's status.
- **`terminal-hub.mjs` → `conhostProbe()`** checks for an output marker from the terminal test. Conhost does not propagate the shell's exit status.
- **`terminal-hub.mjs` → `pickBridge()`** skips failed candidates. Probe results and bridge stderr are cached per process. If a bridge failure leaves the session on pipes, the dock shows the last failure reason from `state.bridgeNote`.

Run `node tests/term-pty.test.mjs` for regression coverage. Set `PI_REQUIRE_PTY=1` to make a real PTY mandatory.

## Bridge provisioning

`terminal-hub.mjs` → `provisionScriptBridge()`:

1. Download the SHA-256-pinned `util-linux-2.40.2-2` package from `repo.msys2.org`. The download cap is 8 MB.
2. Decompress with Node's `zlib.zstdDecompressSync`. This requires Node 22.15 or later.
3. Use **System32 tar**, never a PATH lookup. Extract only `usr/bin/script.exe` into a unique `.tmp-<pid>-<ts>` directory.
4. Run `bridgeUsable()`. Require a regular file, a size of 8 KB–2 MB, and an `MZ` header.
5. Run `bridgeProbe()` before publishing. If it fails, report `pinned bridge cannot create a pty: …`.
6. Publish atomically with `renameSync()` to `data/bin/script/script.exe`.

- A failure backs off for `PROVISION_RETRY_MS` (60 s).
- Set `PI_WEB_TERM_BRIDGE=0` or `PI_WEB_TERM_BRIDGE=pipes` to force pipes.
- An explicitly configured bridge path must exist. A typo is an error, not a trigger for auto-download.

## Generated shell rc

`terminal-hub.mjs` → `ensureRcFile()` writes `data/term-shell.rc`.

- **History:** `HISTFILE=/dev/null` keeps web commands out of the user's Bash history file.
- **Grid:** `stty cols $PI_TERM_COLS rows $PI_TERM_LINES` corrects the `script.exe` default of 80×25. The sizing step is a no-op without a tty. `kill -s WINCH $$` makes readline reread its cached size.
- **Prompt:** At 60 columns or more, `PS1` shows a colored `user:cwd`. Below 60 columns, it uses `\W$ ` so an overlong prompt does not break readline redraws.
- **Prompt markers:** OSC `133;A` and `133;B` wrap both prompts. The rc embeds raw ESC and BEL bytes in single quotes, without `$''`.
- **Exit status and directory:** Before each prompt, `PROMPT_COMMAND` emits `OSC 133;D;<exit>` and `OSC 7;file://<cwd %20-encoded>`. Wterm strips the markers from the display. The client scanner reads them from the stream.

## WebSocket protocol

`/ws/terminal` carries one JSON object per text message. The table uses shorthand for the frame shapes.

| Direction | Frame | Meaning |
|---|---|---|
| Client → server | `{t:"i", d:string}` | Stdin bytes. Limit: `MAX_INPUT` (64 KB) per frame. |
| Client → server | `{t:"reset"}` | Kill and respawn the shell. |
| Client → server | `{t:"kill"}` | Kill without respawning. The Exit button works even with a foreground TUI. |
| Client → server | `{t:"r", cols, rows}` | Remember the client grid for the next spawn. |
| Client → server | `{t:"ping"}` | Keepalive echo. |
| Server → client | `{t:"replay", d}` | Ring history on attach or reattach. |
| Server → client | `{t:"d", d}` | Live output, with stdout and stderr merged. |
| Server → client | `{t:"clear"}` | Tell other sockets to clear the old screen on reset. |
| Server → client | `{t:"state", s}` | Session state and bridge diagnostics. |

- `s` contains `phase`, `tier`, `exit`, `error`, `pid`, `bridge`, and `bridgeNote`.
- `phase` is `starting`, `ready`, `dead`, or `error`.
- `bridge` names the working bridge: `script.exe (msys pty)` or `conhost --headless (ConPTY)`.
- `bridgeNote` explains the pipes tier when a bridge failure caused it.

## Session lifecycle

All process handlers in `terminal-hub.mjs` check `sess.gen`. Handlers from an old generation do nothing.

| Function in `terminal-hub.mjs` | Behavior |
|---|---|
| `newSession(id)` | Starts in `starting` with an empty ring. Creates a `StringDecoder` for each output stream and initializes `onlcrCR`. Reads `wantCols` and `wantRows` from the connect query. |
| `spawnShell(sess, tier)` | Calls `killLive()`, increments `sess.gen`, and picks the bridge at spawn time. Provisioning may have completed since the last spawn. Starts the process with `windowsHide` and wires stdout and stderr. |
| `killLive()` | Gets the PID from the live `sess.proc`. A cleared `sess.pid` cannot leave the old Bash process running. |
| `resetSession()` | Kills the shell and sends `{t:"clear"}`. Keeps one tracked, unref'd 1.5 s recovery timer in case the exit event is lost. |
| `beginSpawn()` | Bumps the generation again so a late exit from the old process is ignored. |
| `killShell()` | Handles Exit. Kills the shell, sets `phase` to `dead`, and does not respawn. |

### Output and replay

- The stream handlers apply ONLCR where needed. The startup stderr filter matches only literal prefixes for two known Bash warnings.
- The filter holds a partial tail only while it can still match a warning. `feed()` switches to `ready` on the first output and releases any held tail so the first prompt is not swallowed.
- `append()` adds output to the ring and coalesces live bytes into `pending`. The ring is trimmed to half once it exceeds 128 KB. A cut can split an escape pair; the emulator resynchronizes.
- Pending output flushes every 30 ms or immediately at 32 KB.
- On attach, `flush()` runs before the new socket is added. The new socket gets the history through replay without painting pending output twice.

### Session limits

| Limit | Behavior |
|---|---|
| `MAX_SESSIONS` | 6. Only detached sessions can be evicted, oldest by activity first. |
| TTL | Detached sessions expire after 15 min idle. `dead` and `error` sessions are reaped after the TTL even if clients remain attached. |
| Sweeper | Runs every 60 s on an unref'd timer. |

## Security

### Upgrade and Origin checks

- `server.mjs` requires a token for non-loopback WebSocket upgrades.
- The hub applies the Origin allowlist when `originGateApplies(req)` says to check. It uses `originAllowed`, the same predicate built in `server.mjs` for `/api/*`.
- WebSocket upgrades are not protected by CORS. The allowlist helps prevent DNS rebinding through a mismatched Origin and Host.

| `PI_WEB_ORIGIN_GATE` | Origin check |
|---|---|
| `auto` | Check loopback peers only. Remote peers still need a token. |
| `strict` | Check all peers. |
| `off` | Disable the Origin check. |

- The allowlist includes `localhost`, `127.0.0.1`, `[::1]`, the hostname, non-internal IPv4 addresses, and `PI_WEB_TERM_ORIGIN` extras.
- When the gate applies, a missing Origin is accepted only from loopback.
- Matching uses exact `host:port` entries. A missing port resolves to 80 for HTTP or 443 for HTTPS. For a TLS proxy, use `PI_WEB_TERM_ORIGIN=name:443`.

### Session credentials and backpressure

| Control | Behavior |
|---|---|
| Session ID | An unguessable ID is the loopback reattach credential. The hub sanitizes it to `[A-Za-z0-9_-]{1,64}` before `terminal-hub.mjs` → `validSessionId()` checks for at least 16 characters. IDs made entirely of digits, `-`, and `_` are rejected. |
| WebSocket payload | A dedicated `WebSocketServer` sets `maxPayload = MAX_INPUT + 64 KB`. It avoids the shared server's 25 MB per-frame allowance. |
| Input backpressure | `terminal-hub.mjs` → `writeInput()` drops input when `stdin.writableLength > 1 MB`. |
| Output backpressure | `terminal-hub.mjs` → `safeSend()` terminates a socket when `bufferedAmount > TERM_MAX_BUFFERED` (4 MB). Reconnect and replay restore the screen. |

The terminal hub does not silently drop live `d` frames. Missing bytes can desynchronize the emulator until it gets a fresh replay. The separate sync hub's `safeSend()` can silently drop frames; those frames carry metadata only.

## Client dock

### Loader and connection

- `src/ui/wterm-loader.ts` races dynamic imports. The preferred source is `/vendor/wterm/wterm.js`, followed by CDN fallbacks on esm.sh and jsDelivr.
- The vendored bundle includes `@wterm/dom@0.5.4`, core, and inlined WASM. Regenerate it with `node vendor-wterm.mjs`. `build.mjs` enforces `node vendor-wterm.mjs --check`.
- Each source has an 8 s timeout. A stalled source cannot hang the panel. CDN fallbacks log a prominent supply-chain warning.
- Before connecting, `src/ui/terminal.tsx` waits up to 300 ms for wterm's first measured `onResize`. The URL carries the measured grid when available, rather than relying on 80×24 and risking clipped TUI rows.
- The client retries at most six times, with exponential backoff capped at 5 s. Before applying `replay`, it clears the view with `ESC[2J ESC[3J ESC[H`.

### OSC markers

- `src/ui/terminal.tsx` → `scanMarkers()` scans incrementally for `\x1b]133;D;` and `\x1b]7;`. It accepts BEL and ST terminators.
- Incomplete sequences carry into the next chunk. Carry is discarded past 4 KB.
- OSC bodies are untrusted. The dock strips control characters from the directory shown in its header.

### Input and controls

- **Mobile entry bar**
  - Compares the input's actual value with a mirror on each event. Sends `\x7f` for removals and streams insertions immediately.
  - Bypasses wterm's compose-per-word touch overlay. Tab can complete without inserting and then deleting a space. A literal `\n` in the value, as sent by some Android IMEs, becomes Enter.
  - Advances the mirror only after a confirmed send. Keys, Ctrl+C, the command bridge, restart, and focus invalidate the mirror to prevent stale input diffs.
- **Click-to-move**
  - Works only in the `pty` tier and on the cursor's row. Caret APIs locate the clicked character. The cursor index is the total text length of its preceding siblings.
  - Sends left or right arrow keys for the difference, clamped to ±500. A direct host listener handles iOS Safari, which does not synthesize clicks for root-delegated handlers in this case.
  - Logs a one-time diagnostic if `.term-cursor` is missing.
- **Key strip**
  - Defaults on for touch. Saves the toggle as `pi.term.keys`. Offers ↑ ↓ ← →, Tab, Esc, and Paste.
  - Holding ↑ or ↓ repeats after 350 ms, then every 70 ms. Release, cancel, and unmount clear the timers.
  - Buttons prevent the default `pointerdown` action to keep wterm's textarea and the OS keyboard focused.
- **Dock resize**
  - Uses pointer capture, handles `pointercancel`, and suppresses text selection during the drag.
  - Supports arrow keys in ±28 px steps, plus Home and End. Saves the dock height as `pi.term.h`.
  - Caps the combined dock, key strip, and entry bar at 70vh.
- **Command bridge**
  - The Bash tool row's **↗ terminal** action sends `command + "\r"` while the shell is `ready` or `starting`.
  - `lastSentRef` prevents duplicate sends for the active command. The send also invalidates the mobile entry mirror.
