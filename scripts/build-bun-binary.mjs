#!/usr/bin/env node
// Build one self-contained pi-web Bun server (UI + worker + dependencies).
// The photon WASM stays beside the executable, matching pi-coding-agent's own
// binary layout. Usage: node scripts/build-bun-binary.mjs --target windows-x64
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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
// module graph. Ship the production resolver tree beside the executable.
fs.cpSync(path.join(ROOT, "node_modules"), path.join(outdir, "runtime", "node_modules"), { recursive: true, dereference: true });
console.log(`[bun-binary] wrote ${outfile} (${(fs.statSync(outfile).size / 1048576).toFixed(1)} MB) + photon_rs_bg.wasm + runtime/node_modules`);
