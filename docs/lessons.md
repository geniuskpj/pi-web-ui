# Patterns, contracts and lessons

Updated 2026-12-21

<!--
원본은 재시도·세션 복원·장애 진단에 필요한 예외 조건과 회귀 테스트를 더 잘 보존합니다.
정리본은 제목과 문서 구조가 간결합니다. 개선본은 그 구조를 유지하면서 빠진 기술 내용을 복원합니다.
-->

- This is a maintenance reference, not a bug tracker.
- It covers upstream contracts, debugging patterns, architecture decisions, and lessons from resolved incidents.
- Use it when changing the corresponding code. The incident fixes are in Git history.

## Upstream contracts and assumptions

Recheck these on every relevant upstream upgrade, including `pi-web-ui`, `pi-ai`, and `pi-coding-agent`.

| Kind | Reference | What to verify |
|---|---|---|
| Contract | Vendored `ChatPanel.setAgent()` | `toolsFactory` must be synchronous. `setAgent()` does not await it. A `Promise` can leave the expected tools missing at boot without a console error. |
| Contract | Vendored `ChatPanel.setAgent()` | ChatPanel prepends `artifactsPanel.tool` to `additionalTools`. That tool does not come from our `toolsFactory`. |
| Assumption | `pi-ai` exec bridge and provider path | TypeBox schemas are JSON-serialized, dropping symbols. Providers receive `parameters: tool.parameters` without schema validation on this path. Recheck plain-JSON schemas if upstream adds TypeBox validation. |
| Assumption | `pi-coding-agent` trust manager — `findNearestTrustEntry()` | Trust lookup walks up parent directories and uses the nearest entry. `/api/pi/system` mirrors that behavior. The app expects `.pi` directly under the workspace root. Set `PI_WS` for worktrees with a nonstandard `.pi` location. |

## Debugging patterns

### Test both sides of a seam

- For every shared format or protocol, add at least one test that uses output from the real producer. Do not rely only on hand-written fixtures.
- Apply this to worker ↔ JSONL, client ↔ `localStorage`, and static router ↔ real files.
- For browser regressions, drive the live page with `cdp_eval` on port `9222`:
  1. Navigate and wait for readiness.
  2. Probe state with `Runtime.evaluate`.
  3. Capture console output and exceptions.
  4. Inspect network entries.

### Make silent failures visible

- Count `[sync] error` entries in server logs. A caught exception can otherwise look like success.
- Watch `legacySyncPuts` in `/api/debug/state`. A skipped write may only show up in a counter.
- Treat a 404 on a known `/api/*` route as unexpected. Do not interpret it as “no session.”

### Keep input-driven work in the event handler

- **Symptom:** `useEffect(..., [q])` can miss an input update or run one value behind. In a live probe, the effect saw `markLine` while state already held `markLineZ`. Both chat find and file-content search showed the problem.
- **Observed mechanism in `preact/hooks` 10.x:** `options.diffed` advances `hook._args` during diffing. Later, `flushAfterPaintEffects` calls the queued callback in `state._value`. An intervening render can leave that callback stale without re-queuing it for the new value.
- **Rule:** Start debounced search, filtering, and autosave from the input handler. Keep the timer or `AbortController` in a ref. Do not try to fix the timing with ref-mirrored dependencies or extra renders.
- **References:** `src/ui/chat.tsx` — `onSearchQuery()`; `src/ui/file-picker.tsx` — `onSearchQuery()`. Keep effects for mounts, prop changes, and stream events.
- **Probe:** Temporarily count effect calls in `window.__probe` and record `[q]` in `window.__probeDeps`. Drive the input, then read both with `cdp_eval`.

### Code review checks

| Check | Why it matters |
|---|---|
| Set success flags from the operation result. | `media-egress.put()` must set `persisted` only after a successful write. `evict()` prefers persisted entries because they can be re-read. Marking a failed write as persisted can lose data. |
| Count usage from messages, not events. | `message_end` and `turn_end` can carry the same assistant message. Summing both double-counts usage and can trip budgets early. Follow `UsageBar`; use events for progress. |
| Include every ID an action needs. | A peer snapshot needs the child’s `sessionId` for open or retry. Tool results need `peerId` for links and stop, steer, or retry actions. |
| Cancel on clear. | In `src/ui/chat.tsx` find, an in-flight request could repopulate cleared results. On empty input, cancel pending work, reset generation markers, and clear results. |

### Diagnostic tools

These tools are for diagnosis, not regression tests.

| File or command | Use |
|---|---|
| `ws-diag/data-reduction.bench.mjs` · `npm run bench:data` | Measure frame counts and bytes. |
| `ws-diag/simple-llm-timing.mjs` | Compare solo and parallel provider requests. Time socket, TLS, TTFB, and first-byte stages to distinguish endpoint queuing from a local stall. |
| `ws-diag/log-proxy.mjs` | Capture request bodies for field-by-field comparisons, such as pi CLI versus web. |
| `ws-diag/dump-model.mjs` | Show what the merged catalog resolves for a model ID. |
| `ws-diag/web-vs-tui-ab.mjs` | Interleave CLI and web runs in the same minute. Compare paired timings; absolute latency varies widely. |

### Boot and runtime diagnostics

- **Boot breadcrumbs:** Use `dlog.debug("[init]", since(), "boot model:", bootModel.id)`. `npm run build:debug` keeps these logs. The production build strips them with esbuild’s `__DEBUG__: "false"` define.
- **Runtime diagnostics:** Use `diag.debug("source", "message", { key: "value" })` or `diag.warn("source", "message")`. The ring buffer retains the last 2,000 entries, including levels and trace IDs.
- **Bug reports:** Open the in-app floating action button and select **Copy Diagnostics**.

### Check brace depth after a splice

- Count `{` as `+1` and `}` as `-1`. A nonzero final depth can flag a missing brace.
- This is a quick check, not a parser. Braces in strings and comments can skew the count. Confirm with the build or parser.

### Preserve indentation in nested edits

- Avoid tools that reindent a multi-level replacement to match a single anchor. They can flatten nested blocks.
- Write the replacement separately and splice it with a script. Normalize CRLF to LF for matching, require each anchor to match exactly once, and restore the original line endings when writing.
- Compare `git diff --stat` with `git diff -w --stat`. If they differ, inspect for unintended whitespace churn.

## Architecture decisions

| Decision | Reason |
|---|---|
| Run the agent in the browser by default. | The in-browser path is proven and simpler. `agent-hub.mjs` supports server-side agents, but the `ProxyAgent` WebSocket adapter needs more testing before wider use. |
| Use `LocalStorageBackend`, not IndexedDB. | IndexedDB can hang on wedged profiles. `localStorage` is synchronous; the server mirror provides durability. |
| Proxy LLM requests over same-origin HTTP. | Browser CORS blocks direct calls to providers. The proxy uses `undici`, a stall watchdog, and abort propagation. |
| Store sessions as JSONL. | This matches pi’s native format. Line 1 holds metadata. One message per subsequent line lets readers recover complete records after a partial write. |
| List only custom models in the selector. | The built-in catalog requires browser-side provider keys. Custom providers from pi config supply the models this app uses. |

## Resume retry at the failure point

- A retry is not a new prompt. Calling `agent.prompt(text)` appends another user message.
- Run retry where the transcript is owned. For server-side sessions, that is `agent-hub.mjs`, not the browser mirror.

### Retry behavior

1. Drop trailing assistant messages with `stopReason` set to `"error"` or `"aborted"`. Remove any tool results they orphaned.
2. Refuse retry if `dropped === 0`. Never regenerate a healthy turn.
3. Repair a dangling `toolCall` without a `toolResult` as `prompt()` does.
4. Call `agent.continue()` from `pi-agent-core`. It resumes on the same transcript without duplicating the user turn or rerunning completed tools.
5. If an assistant tail prevents continuation, remove the last user turn before resending it.

Leave the versions sidecar untouched. If resubmitting an edit fails, its saved delta must remain available.

### Automatic retry

- `agent-hub.mjs` — `setAutoRetry()` invokes the same retry operation from `agent_end`.
- Retry transient failures: 429, rate-limit or quota errors, overload, 5xx, `ECONNRESET`, `ETIMEDOUT`, fetch failures, and socket hangups.
- Do not auto-retry 401, 403, invalid keys, or context overflow.
- `attempts` defaults to five. The delays are 3s, 6s, 9s, 10s, and 30s. Honor `Retry-After`.
- Reset the counter on success or any user action.

### Regression tests

- Run `npm run test:retry`. See `tests/retry.test.mjs` for the real hub harness.
- Register a `pi-ai` faux provider with `registerFauxProvider({ api, provider, models })`. Use `setResponses()` to queue a `fauxAssistantMessage()` with `stopReason: "error"` and a 429, followed by a successful message with `fauxText("ok")`.
- Point `modelsStore` at the faux model. Stub `persist`, `broadcast`, and `versions` for deterministic tests without network access or credentials.

## Validate origins behind TLS proxies

- Match exact `host:port` pairs. Comparing only hostnames would trust other local apps on different ports.
- For an `Origin` without a port, use the scheme default: HTTP `:80`, HTTPS `:443`. URL parsing can omit an explicit default port.
- For a portless `Host` forwarded by a proxy, consider the app port, `:80`, and `:443`. Configure the public terminal origin explicitly, for example `PI_WEB_TERM_ORIGIN=name:443`.
- Reject malformed origins. Do not use suffix or substring matching.
- Grant the loopback token exemption only when both the peer and the requested host are local. A local reverse proxy may forward requests for a public hostname. This rule applies in every `PI_WEB_ORIGIN_GATE` mode.
- Run the origin gate before the token gate. An origin or host rejection should return 403 before token validation can return 401.
- **References:** `server.mjs` — `hostName()`, `hostCandidates()`, `isLocalHost()`, and `authorized()`. Pass the same `originAllowed` predicate to the terminal hub so the checks cannot drift.
- **Regression:** `npm run test:security` covers a different-port origin, a loopback peer with a public Host and no token, portless proxy requests, and token enforcement with the origin gate `off`.

## Hydrate sessions before sending the first snapshot

- A fresh browser can show an empty chat even when the disk mirror is intact.
- A new agent already contains a system message. `messages.length > 0` therefore does not prove that the transcript was loaded.
- Attach races, cold prompts, and earlier attaches can all create an entry before the store read.
- `agent-hub.mjs` — `attach()` must await `_ensureEntry()` before taking the first snapshot. Fixing the flag alone does not fix the ordering.
- Only populate entries with no non-system messages. Never overwrite a live transcript.

```text
attach()
  |
  v
await _ensureEntry()
  |
  v
take snapshot -> send first frame
```

| Input or store outcome | `entry.hydrated` behavior |
|---|---|
| Caller supplies messages via `getSession(id, { messages })`. | Set it. The caller asserts the transcript. |
| Store load succeeds. | Set it. |
| Store returns a miss. | Set it. Do not query again on every attach for a new session. |
| Store read fails. | Leave it unset. A later call can retry. |

- **Regression:** `npm run test:hydration` covers sparse attach to a pre-created entry.

## Make test summaries agree with exit status

- Report both passes and failures. Do not make readers inspect stderr to learn that a passing-looking summary came from a failing run.
- Check the exit status in local runs and CI. `npm run test:versions` once printed a pass count while exiting `1`.
- Assert the contract: every expected version is restorable. Do not hard-code a version ID. Content-hash deduplication can reuse an ID for a byte-identical edit and shift later IDs.

## Probe terminal capability, not binary presence

- A valid `script.exe` can still fail to allocate a PTY. A package checksum, PE header, or file size does not prove that a shell will get a TTY.
- Probe each bridge by running it with the real shell. If the MSYS route fails, check whether `/dev/ptmx` is available in that runtime.
- Try `script.exe` first, then Windows ConPTY via `conhost.exe --headless`. Choose a bridge that proves it can provide a TTY. ConPTY needs no extra download or native module.
- If the hub falls back to pipes, surface the reason. Full-screen programs such as `nano` and `vim` need a terminal.
- Verify end to end by opening `nano` in the terminal dock.
- Shut down gracefully or reap leftover shells and consoles. A forced server stop can skip hub cleanup; leaked processes and kernel objects can eventually prevent new PTY allocations.
