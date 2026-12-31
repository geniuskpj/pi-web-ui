# Patchnotes

## 2027-01-01 — Gemini tool calls: `400 Function call is missing a thought_signature … position 2`

Tool-using turns against Gemini could leave the native `generateContent`
adapter and hit the OpenAI-compatible path, which cannot carry
`thought_signature` on `functionCall` parts. Google rejects the request
with HTTP 400 (repro: `function call default_api:read_file, position 2`).

Root causes (deepwiki review of `agent-hub.mjs` / `lib/google-generative.mjs` /
`src/main.tsx`; confirmed by the vendored `pi-agent-core` sources):

- The stream function was picked once, at session creation, and frozen on the
  `Agent` (`streamFunction` is constructor-bound; there is no `streamFn` setter).
  A session created before switching to Gemini kept `streamSimple` forever.
- The in-browser (`?local=1`) agent path assigned `agent.streamFn = …` after
  construction — a dead write — so plain `streamSimple` ran and the proxy
  dispatcher never ran either.
- Force-kill rebuilds fell back to `streamSimple` when no explicit backend was
  remembered.
- The native adapter emitted consecutive `toolResult`s as separate user
  `functionResponse` turns (Gemini wants ONE turn with parallel parts) and
  dropped plain-string user content.

Changes:

- `agent-hub.mjs` — new per-call `routeStreamFn` dispatched on the live
  `state.model` (`google` → `streamGoogle`, else `streamSimple`); used by
  `getSession` and the force-kill rebuild (`_makeAgent`). `_defaultModel()`
  fallback now prefers providers with an API key. Mid-session `setModel`
  switches now route correctly with no extra wiring.
- `lib/google-generative.mjs` — consecutive `toolResult`s merge into a single
  user `functionResponse` turn; plain-string user content is kept; usage
  accounting matches pi-ai's Google adapters (`input = prompt − cached`,
  `output = candidates + thoughts`, `reasoning = thoughts`).
- `src/ui/proxy-stream.ts` — `createProxyStreamFn` dispatches
  `provider === "google"` to `streamGoogle`.
- `src/main.tsx` — the proxy-aware streamFn and key resolver are now
  constructor-bound (the dead post-construction assignments are gone).

Verification: `google-generative` 11/11, `force-kill` 15/15, `arena-peer` 49/49,
`compact`, `fork-rewrite`, `hub-hydration`, `restore-toolcall`, `subagent` pass.
(The `retry` "default hub cap is 2" check fails in shells exporting
`PI_WEB_LLM_CONCURRENCY=5` — pre-existing, unrelated.)

Effect: server-side changes need a server restart; the browser bundle is
content-hashed and picked up on next page load. Gemini hosted under a
non-`google` provider name (e.g. `github-copilot`) is unchanged — copilot keys
must not hit Google's native endpoint.
