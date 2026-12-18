#!/usr/bin/env node
// Build one self-contained pi-web Bun server (UI + worker + dependencies).
// The photon WASM stays beside the executable, matching pi-coding-agent's own
// binary layout. Usage: node scripts/build-bun-binary.mjs --target windows-x64
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSION_PACKAGE_ROOTS = ["@earendil-works/pi-ai", "@earendil-works/pi-agent-core"];

// Only the packages an extension can import from pi itself plus their runtime
// dependency closure. Server/UI-only dependencies (Hono, Preact, esbuild, etc.)
// do not belong in this resolver tree.
function extensionPackageClosure() {
	const modulesRoot = path.join(ROOT, "node_modules");
	const packages = new Map();
	const visit = (name) => {
		if (packages.has(name)) return;
		const source = path.join(modulesRoot, ...name.split("/"));
		const manifestFile = path.join(source, "package.json");
		if (!fs.existsSync(manifestFile)) throw new Error(`Missing extension runtime dependency: ${name} (${manifestFile})`);
		const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
		packages.set(name, source);
		for (const dependency of Object.keys(manifest.dependencies || {})) visit(dependency);
	};
	for (const name of EXTENSION_PACKAGE_ROOTS) visit(name);
	return packages;
}

const args = process.argv.slice(2);
const flag = (name) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
};
const target = flag("--target") || `${process.platform === "win32" ? "windows" : process.platform}-x64`;
if (!new Set(["linux-x64", "windows-x64"]).has(target)) {
	throw new Error(`Unsupported target "${target}" (expected linux-x64 or windows-x64)`);
}
const outdir = path.resolve(ROOT, flag("--out") || path.join("release", `bun-${target}`));
const outfile = path.join(outdir, target === "windows-x64" ? "pi-web-ui.exe" : "pi-web-ui");
fs.mkdirSync(outdir, { recursive: true });

const bun = process.env.BUN_BIN || (process.platform === "win32" ? "bun.exe" : "bun");
const compileArgs = [
	"build", "--compile",
	// Project-level Bun config/env must not change a released server's behavior.
	"--no-compile-autoload-bunfig",
	"--no-compile-autoload-dotenv",
	// Runtime pi extensions can have package.json main/exports maps.
	"--compile-autoload-package-json",
	"--asset", "./public",
	"--target", `bun-${target}`,
	// Workers must be explicit standalone entrypoints (Bun's documented rule).
	"./server.mjs", "./session-worker.mjs",
	"--outfile", outfile,
];
console.log(`[bun-binary] ${target}: ${bun} ${compileArgs.join(" ")}`);
execFileSync(bun, compileArgs, { cwd: ROOT, stdio: "inherit", env: { ...process.env, NODE_ENV: "production" } });

const photon = path.join(ROOT, "node_modules", "@silvia-odwyer", "photon-node", "photon_rs_bg.wasm");
for (const file of [outfile, photon]) {
	if (!fs.existsSync(file) || fs.statSync(file).size === 0) throw new Error(`Missing/empty build input: ${file}`);
}
fs.copyFileSync(photon, path.join(outdir, "photon_rs_bg.wasm"));
for (const name of ["package.json", ".env.example", "README.md"]) {
	fs.copyFileSync(path.join(ROOT, name), path.join(outdir, name));
}
fs.cpSync(path.join(ROOT, "docs"), path.join(outdir, "docs"), { recursive: true });
// External pi extensions import packages from disk, not from Bun's embedded
// module graph. Ship only their focused production dependency closure.
const runtimeModules = path.join(outdir, "runtime", "node_modules");
fs.rmSync(runtimeModules, { recursive: true, force: true }); // drop stale whole-tree builds
const extensionPackages = extensionPackageClosure();
for (const [name, source] of extensionPackages) {
	fs.cpSync(source, path.join(runtimeModules, ...name.split("/")), { recursive: true, dereference: true });
}
console.log(`[bun-binary] extension runtime: ${extensionPackages.size} packages (not the whole node_modules)`);
console.log(`[bun-binary] wrote ${outfile} (${(fs.statSync(outfile).size / 1048576).toFixed(1)} MB) + photon_rs_bg.wasm + filtered runtime/node_modules`);
