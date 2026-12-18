#!/usr/bin/env node
// CI smoke test: run a Bun artifact from a clean directory, prove the embedded UI
// and worker-backed session store answer, then use the authenticated shutdown API.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const binary = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (!binary || !fs.existsSync(binary)) throw new Error("Usage: node scripts/smoke-bun-binary.mjs <pi-web-ui[.exe]>");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-bun-smoke-"));
const deploy = path.join(root, "deploy");
fs.mkdirSync(deploy, { recursive: true });
const deployedBinary = path.join(deploy, path.basename(binary));
const nodeBundle = deployedBinary.endsWith(".mjs");
fs.copyFileSync(binary, deployedBinary);
if (nodeBundle) {
	// esbuild keeps static frontend files as assets; they are not embedded by
	// Node's single-file loader, so deploy them beside server.mjs.
	const publicDir = path.join(path.dirname(binary), "public");
	if (!fs.existsSync(publicDir)) throw new Error("public/ is missing beside the Node server bundle");
	fs.cpSync(publicDir, path.join(deploy, "public"), { recursive: true });
	const worker = path.join(path.dirname(binary), "session-worker.mjs");
	if (!fs.existsSync(worker)) throw new Error("session-worker.mjs is missing beside the Node server bundle");
	fs.copyFileSync(worker, path.join(deploy, "session-worker.mjs"));
}
const photon = path.join(path.dirname(binary), "photon_rs_bg.wasm");
if (!fs.existsSync(photon)) throw new Error("photon_rs_bg.wasm is missing beside the binary");
fs.copyFileSync(photon, path.join(deploy, "photon_rs_bg.wasm"));
// A clean deployment includes the external-extension resolver tree as well as
// the executable; otherwise stageRuntimeModules() has nothing to link.
const runtime = path.join(path.dirname(binary), "runtime");
if (!fs.existsSync(runtime)) throw new Error("runtime/ is missing beside the binary");
for (const name of ["@earendil-works/pi-ai"]) {
	if (!fs.existsSync(path.join(runtime, "node_modules", ...name.split("/")))) throw new Error(`extension runtime is missing ${name}`);
}
for (const name of ["openai", "typebox", "@earendil-works/pi-agent-core", "hono", "preact", "marked", "highlight.js", "esbuild", "typescript"]) {
	if (fs.existsSync(path.join(runtime, "node_modules", name))) throw new Error(`runtime contains server/UI-only package ${name}; pack the extension closure instead`);
}
fs.cpSync(runtime, path.join(deploy, "runtime"), { recursive: true, dereference: true });
// The smoke environment deliberately starts empty. Leave PI_WS absent: the server
// must create a workspace supplied through .env instead of failing realpathSync.
const piDir = path.join(root, "pi");
const workspaceDir = path.join(root, "workspace");
const dataDir = path.join(root, "data");
for (const dir of [piDir, dataDir]) fs.mkdirSync(dir, { recursive: true });
// Exercise the packaged runtime resolver, not just the embedded server bundle.
const extensionDir = path.join(piDir, "extensions");
fs.mkdirSync(extensionDir, { recursive: true });
fs.writeFileSync(path.join(extensionDir, "smoke-extension.ts"), `
import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-coding-agent";
export default function (pi) {
  pi.registerTool(defineTool({
    name: "smoke_external_extension",
    description: "proves external extension package resolution",
    parameters: Type.Object({}),
    async execute() { return { content: [{ type: "text", text: "ok" }] }; }
  }));
}
`);

const port = await new Promise((resolve, reject) => {
	const listener = net.createServer();
	listener.once("error", reject);
	listener.listen(0, "127.0.0.1", () => {
		const value = listener.address().port;
		listener.close(() => resolve(value));
	});
});
const origin = `http://127.0.0.1:${port}`;
const smokeToken = "ci-smoke-token";
// Prove .env discovery on BOTH platforms: the listener, filesystem roots and
// auth token come from this file, never from exported PI_* environment values.
const dotEnvText = [
	"HOST=127.0.0.1",
	`PORT=${port}`,
	`PI_DIR=${piDir}`,
	`PI_WS=${workspaceDir}`,
	`PI_WEB_DATA_DIR=${dataDir}`,
	"PI_WEB_PEERS=off",
	"PI_WEB_TERM_BRIDGE=pipes",
	`PI_WEB_TOKEN=${smokeToken}`,
	"",
].join("\n");
// UTF-16LE BOM is the Windows-Notepad case that used to fail silently.
fs.writeFileSync(path.join(deploy, ".env"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(dotEnvText, "utf16le")]));
const childEnv = { ...process.env };
for (const key of ["HOST", "PORT", "PI_WEB_HOST", "PI_WEB_PORT", "PI_DIR", "PI_WS", "PI_WEB_DATA_DIR", "PI_WEB_PEERS", "PI_WEB_TERM_BRIDGE", "PI_WEB_TOKEN", "PI_WEB_ENV_FILE"]) delete childEnv[key];
// Windows covers the explicit path variable too; Linux covers discovery only.
if (process.platform === "win32") childEnv.PI_WEB_ENV_FILE = path.join(deploy, ".env");
// A Node bundle uses the same packaged defaults as a Bun executable.
if (nodeBundle) childEnv.PI_WEB_PACKAGED = "1";
let child;
let exited;
let llm;
let output = "";
try {
	child = nodeBundle
		? spawn(process.execPath, [deployedBinary], { cwd: deploy, env: childEnv, stdio: ["ignore", "pipe", "pipe"] })
		: spawn(deployedBinary, [], {
			cwd: deploy,
			env: childEnv,
			stdio: ["ignore", "pipe", "pipe"],
		});
	exited = new Promise((resolve) => child.once("exit", resolve));
	const capture = (chunk) => { output = (output + chunk.toString()).slice(-16000); };
	child.stdout.on("data", capture);
	child.stderr.on("data", capture);
	let healthy = false;
	for (let i = 0; i < 120 && !healthy; i++) {
		if (child.exitCode !== null) throw new Error(`binary exited early (${child.exitCode})`);
		try {
			const r = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1000) });
			healthy = r.ok && (await r.json())?.ok === true;
		} catch { /* listener not ready */ }
		if (!healthy) await new Promise((r) => setTimeout(r, 250));
	}
	if (!healthy) throw new Error("server did not become healthy in 30s");
	const htmlResponse = await fetch(`${origin}/`);
	const html = await htmlResponse.text();
	if (!htmlResponse.ok || !html.includes("/assets/app-")) throw new Error(`embedded index invalid (${htmlResponse.status})`);
	const asset = html.match(/(?:src|href)="(\/assets\/app-[^"]+\.js)"/)?.[1];
	if (!asset) throw new Error("index did not name a hashed application bundle");
	const js = await fetch(`${origin}${asset}`);
	const jsBytes = await js.arrayBuffer();
	if (!js.ok || jsBytes.byteLength < 1000) throw new Error(`embedded application bundle invalid (${js.status}, ${jsBytes.byteLength} bytes)`);
	const sessions = await fetch(`${origin}/api/sessions`);
	const sessionBody = await sessions.json();
	if (!sessions.ok || !Array.isArray(sessionBody?.sessions)) throw new Error(`worker-backed /api/sessions failed (${sessions.status})`);
	const tools = await fetch(`${origin}/api/exec/tools`, { headers: { "x-pi-web-token": smokeToken } });
	const toolBody = await tools.json();
	if (!tools.ok || !Array.isArray(toolBody?.tools) || !toolBody.tools.some((tool) => tool?.name === "smoke_external_extension")) {
		throw new Error(`external extension did not load (${tools.status}): ${JSON.stringify(toolBody).slice(0, 500)}`);
	}
	// End-to-end OpenAI-compatible provider check: build a real assistant turn
	// through the same client used for chat completions, then inspect the transcript.
	llm = http.createServer((req, res) => {
		if (req.method !== "POST" || req.url !== "/chat/completions") { res.writeHead(404); res.end(); return; }
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write('data: {"id":"chat-1","object":"chat.completion.chunk","created":1,"model":"mock-model","choices":[{"index":0,"delta":{"role":"assistant","content":"MOCK_OK"},"finish_reason":null}]}\n\n');
		res.write('data: {"id":"chat-2","object":"chat.completion.chunk","created":1,"model":"mock-model","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n');
		res.write('data: {"id":"chat-3","object":"chat.completion.chunk","created":1,"model":"mock-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
		res.end("data: [DONE]\n\n");
	});
	await new Promise((r) => llm.listen(0, "127.0.0.1", r));
	const llmUrl = `http://127.0.0.1:${llm.address().port}`;
	const modelsJson = { providers: { mock: { baseUrl: llmUrl, api: "openai-completions", models: [{ id: "mock-model", reasoning: false, input: ["text"] }] } } };
	fs.writeFileSync(path.join(piDir, "models.json"), JSON.stringify(modelsJson));
	const catalog = await fetch(`${origin}/api/pi/config`);
	if (!catalog.ok) throw new Error(`provider catalog refresh failed (${catalog.status})`);
	const prompted = await fetch(`${origin}/api/agent/prompt`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ sessionId: "smoke-session-123456", content: "Return MOCK_OK" }),
	});
	const promptBody = await prompted.json();
	if (!prompted.ok || promptBody?.accepted !== true) throw new Error(`mock provider prompt failed (${prompted.status}): ${JSON.stringify(promptBody)}`);
	const state = await fetch(`${origin}/api/agent/session/smoke-session-123456`);
	const stateBody = await state.json();
	const assistantText = (stateBody?.messages || []).filter((m) => m?.role === "assistant").flatMap((m) => Array.isArray(m.content) ? m.content : []).filter((p) => p?.type === "text").map((p) => p.text).join("\n");
	if (!assistantText.includes("MOCK_OK")) throw new Error(`mock provider returned no MOCK_OK: ${JSON.stringify(stateBody).slice(0, 800)}`);
	const stopping = await fetch(`${origin}/api/server/shutdown`, { method: "POST", headers: { "x-pi-web-token": smokeToken } });
	if (!stopping.ok) throw new Error(`authenticated shutdown failed (${stopping.status})`);
	await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error("shutdown timed out")), 20000))]);
	console.log(`[bun-smoke] OK: .env config, health, embedded UI + bundle, session worker, external extension, OpenAI-compatible turn, graceful shutdown (${path.basename(binary)})`);
} catch (err) {
	console.error(`[bun-smoke] FAIL: ${err?.message || err}\n${output}`);
	try {
		if (child && child.exitCode === null) {
			if (process.platform === "win32") execFileSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
			else child.kill("SIGKILL");
			// Wait for file handles (worker + staged runtime junctions) to close.
			await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
		}
	} catch { /* best effort */ }
	process.exitCode = 1;
} finally {
	if (llm) await new Promise((r) => llm.close(r));
	// Windows can briefly retain a worker/junction handle. Cleanup is best effort
	// and must never hide the actual smoke result behind a secondary EPERM.
	let cleanupError;
	for (let i = 0; i < 5; i++) {
		try { fs.rmSync(root, { recursive: true, force: true }); cleanupError = null; break; }
		catch (err) { cleanupError = err; await new Promise((r) => setTimeout(r, 250)); }
	}
	if (cleanupError) console.warn(`[bun-smoke] cleanup warning: ${cleanupError?.message || cleanupError}`);
}
