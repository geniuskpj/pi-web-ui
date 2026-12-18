// Build the small OpenAI-compatible client used by all packaged servers.
// Generated from the installed SDK in CI; no vendored openai.mjs is required.
import fs from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";

export async function buildOpenAIClient(root) {
	const outdir = path.join(root, "release", "openai-client");
	fs.mkdirSync(outdir, { recursive: true });
	const outfile = path.join(outdir, "openai.mjs");
	await esbuild.build({
		entryPoints: [path.join(root, "node_modules", "openai", "index.mjs")],
		outfile,
		bundle: true,
		minify: true,
		treeShaking: true,
		platform: "node",
		format: "esm",
		target: "esnext",
		sourcemap: false,
		logLevel: "info",
	});
	console.log(`[openai-client] generated ${outfile} (${fs.statSync(outfile).size} bytes)`);
	return outfile;
}
