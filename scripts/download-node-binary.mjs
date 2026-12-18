#!/usr/bin/env node
// Download the pinned Node runtime used by the Tauri GUI sidecar (Ubuntu host).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = process.argv.includes("--target") ? process.argv[process.argv.indexOf("--target") + 1] : `${process.platform === "win32" ? "windows" : process.platform}-x64`;
const version = process.env.PI_WEB_NODE_VERSION || "24.24.0";
const spec = {
	"linux-x64": { archive: `node-v${version}-linux-x64.tar.xz`, binary: path.join(`node-v${version}-linux-x64`, "bin", "node"), output: "node" },
	"windows-x64": { archive: `node-v${version}-win-x64.zip`, binary: path.join(`node-v${version}-win-x64`, "node.exe"), output: "node.exe" },
}[target];
if (!spec) throw new Error(`Unsupported target: ${target}`);
const url = `https://nodejs.org/dist/v${version}/${spec.archive}`;
const work = path.join(ROOT, "release", "node-downloads");
fs.mkdirSync(work, { recursive: true });
const archive = path.join(work, spec.archive);
console.log(`[gui-node] download ${url}`);
const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
if (!response.ok) throw new Error(`Node download failed: HTTP ${response.status}`);
fs.writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
if (target === "linux-x64") execFileSync("tar", ["-xJf", archive, "-C", work], { stdio: "inherit" });
else execFileSync("unzip", ["-q", archive, "-d", work], { stdio: "inherit" });
const outputDir = path.join(ROOT, "gui", "src-tauri", "runtime");
fs.mkdirSync(outputDir, { recursive: true });
const output = path.join(outputDir, spec.output);
fs.copyFileSync(path.join(work, spec.binary), output);
if (target === "linux-x64") fs.chmodSync(output, 0o755);
console.log(`[gui-node] wrote ${output} (${(fs.statSync(output).size / 1048576).toFixed(1)} MB, Node ${version})`);
