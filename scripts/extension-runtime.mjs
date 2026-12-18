// Minimal runtime for external .pi/extensions. Current extensions need Type from
// pi-ai, not the provider transports. Keep the real OpenAI/pi-ai implementation
// inside the server bundle and expose only this tiny compatibility surface.
import fs from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";

export async function writeExtensionRuntime(root, outdir) {
	const runtimeModules = path.join(outdir, "runtime", "node_modules");
	fs.rmSync(runtimeModules, { recursive: true, force: true }); // remove stale/full runtimes
	const shimDir = path.join(runtimeModules, "@earendil-works", "pi-ai");
	fs.mkdirSync(shimDir, { recursive: true });
	fs.writeFileSync(path.join(shimDir, "package.json"), JSON.stringify({
		name: "@earendil-works/pi-ai",
		type: "module",
		main: "index.mjs",
		exports: { ".": "./index.mjs" },
	}, null, 2) + "\n");
	// Apply esbuild to TypeBox too: the extension shim is self-contained and
	// no separate typebox package is shipped alongside it.
	await esbuild.build({
		stdin: {
			contents: "export { Type } from \"typebox\";",
			resolveDir: root,
			loader: "js",
		},
		outfile: path.join(shimDir, "index.mjs"),
		bundle: true,
		minify: true,
		treeShaking: true,
		platform: "node",
		format: "esm",
		target: "esnext",
		sourcemap: false,
		logLevel: "warning",
	});
	return runtimeModules;
}
