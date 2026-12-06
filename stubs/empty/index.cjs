// nvidia-only build stub — this provider SDK is intentionally not installed.
// pi-ai's registry imports it eagerly, but the provider is never constructed in
// this web UI (only OpenAI-compatible providers are used). If you need it, remove
// the override in package.json and reinstall.
const msg = "[pi-web-ui] provider removed in nvidia-only build — add the override back in package.json to restore";
const stub = new Proxy(function stub() {}, {
	construct() { throw new Error(msg); },
	apply() { throw new Error(msg); },
	get(t, k) { if (k === Symbol.toPrimitive || k === "toString") return () => "stub"; return stub; },
});
module.exports = stub;

// Node's cjs-module-lexer must statically SEE these names, or pi-ai's google provider
// modules (`import { FinishReason, … } from "@google/genai"`) throw at import time with
// "Named export 'FinishReason' not found … CommonJS module" (2026-12-06). The values stay
// the inert stub: the provider is never constructed in this build (OpenAI-compatible
// only), and if it ever is, the Proxy's construct/apply traps throw the clear message.
module.exports.GoogleGenAI = stub.GoogleGenAI;
module.exports.FinishReason = stub.FinishReason;
module.exports.FunctionCallingConfigMode = stub.FunctionCallingConfigMode;
module.exports.ThinkingLevel = stub.ThinkingLevel;
module.exports.ResourceScope = stub.ResourceScope;
