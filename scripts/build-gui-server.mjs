#!/usr/bin/env node
// Bundle the GUI's Node server and its session worker with esbuild. No Bun
// executable and no duplicate provider packages are shipped in the GUI.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { writeExtensionRuntime } from "./extension-runtime.mjs";
import { buildOpenAIClient } from "./build-openai-client.mjs";
import { builtinModules } from "node:module";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
};
const target = flag("--target") || `${process.platform === "win32" ? "windows" : process.platform}-x64`;
if (!new Set(["linux-x64", "windows-x64"]).has(target)) throw new Error(`Unsupported target: ${target}`);
const outdir = path.join(ROOT, "release", `gui-server-${target}`);
fs.rmSync(outdir, { recursive: true, force: true });
fs.mkdirSync(outdir, { recursive: true });
const openaiBundle = await buildOpenAIClient(ROOT);

const result = await esbuild.build({
	entryPoints: [path.join(ROOT, "server.mjs"), path.join(ROOT, "session-worker.mjs")],
	outdir,
	entryNames: "[name]",
	outExtension: { ".js": ".mjs" },
	bundle: true,
	// Bundle every imported JS package (pi-ai, OpenAI, Hono, undici, ws, etc.),
	// not only the OpenAI alias and extension shim. No full package is external.
	external: [],
	alias: { openai: openaiBundle },
	platform: "node",
	format: "esm",
	target: "node24",
	minify: true,
	treeShaking: true,
	legalComments: "eof",
	logLevel: "info",
	metafile: true,
	banner: {
		js: [
			"import { createRequire as __piCreateRequire } from 'node:module';",
			"import { fileURLToPath as __piFileURLToPath } from 'node:url';",
			"import { dirname as __piDirname } from 'node:path';",
			"const require = __piCreateRequire(import.meta.url);",
			"const __filename = __piFileURLToPath(import.meta.url);",
			"const __dirname = __piDirname(__filename);",
		].join("\n"),
	},
});

const builtins = new Set(builtinModules);
const NATIVE_WS_ADDONS = new Set(["bufferutil", "utf-8-validate"]); // optional native ws accelerators; JS fallback is bundled
const externalImports = Object.values(result.metafile?.outputs || {}).flatMap((output) =>
	Object.entries(output.imports || {}).filter(([, details]) => details.external && !builtins.has(details.path) && !details.path.startsWith("node:") && !NATIVE_WS_ADDONS.has(details.path)),
).map(([, details]) => details.path);
if (externalImports.length) throw new Error(`Unbundled npm imports remain external: ${externalImports.join(", ")}`);
console.log("[gui-server] verified: every non-builtin import is bundled");

fs.cpSync(path.join(ROOT, "public"), path.join(outdir, "public"), { recursive: true });
fs.copyFileSync(path.join(ROOT, "node_modules", "@silvia-odwyer", "photon-node", "photon_rs_bg.wasm"), path.join(outdir, "photon_rs_bg.wasm"));
for (const name of ["package.json", "package-lock.json", ".env.example", "README.md", "stop.mjs"]) fs.copyFileSync(path.join(ROOT, name), path.join(outdir, name));
fs.mkdirSync(path.join(outdir, "lib"), { recursive: true });
fs.copyFileSync(path.join(ROOT, "lib", "server-info.mjs"), path.join(outdir, "lib", "server-info.mjs"));
fs.cpSync(path.join(ROOT, "docs"), path.join(outdir, "docs"), { recursive: true });
await writeExtensionRuntime(ROOT, outdir);
for (const name of ["server.mjs", "session-worker.mjs"]) {
	if (!fs.existsSync(path.join(outdir, name))) throw new Error(`Missing GUI server output: ${name}`);
}
console.log(`[gui-server] wrote ${outdir} (Node + bundled server/worker + minimal extension runtime)`);
