// Invoked by build-bun-binary.mjs with Bun itself. Use the user's small,
// already-bundled OpenAI client instead of bundling node_modules/openai again.
import path from "node:path";

const [target, outfile] = process.argv.slice(2);
if (!target || !outfile) throw new Error("Usage: bun run scripts/compile-bun.mjs <bun-target> <outfile>");
const result = await Bun.build({
	entrypoints: ["./server.mjs", "./session-worker.mjs"],
	// Bundle every dependency too: minify + tree-shake, not just the OpenAI alias.
	target: "esnext",
	// Same rule for the Bun executable: bundle every JS dependency.
	packages: "bundle",
	minify: { whitespace: true, identifiers: true, syntax: true },
	treeShaking: true,
	compile: {
		target,
		outfile,
		assets: ["./public"],
		autoloadBunfig: false,
		autoloadDotenv: false,
		autoloadPackageJson: true,
	},
	plugins: [{
		name: "openai-bundle-alias",
		setup(build) {
			build.onResolve({ filter: /^openai$/ }, () => ({ path: path.resolve("release/openai-client/openai.mjs") }));
		},
	}],
});
if (!result.success) {
	for (const message of result.logs) console.error(message);
	throw new Error("Bun compile failed");
}
