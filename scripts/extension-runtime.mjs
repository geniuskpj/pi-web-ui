// Minimal runtime for external .pi/extensions. Current extensions need Type from
// pi-ai, not the provider transports. Keep the real OpenAI/pi-ai implementation
// inside the server bundle and expose only this tiny compatibility surface.
import fs from "node:fs";
import path from "node:path";

export function writeExtensionRuntime(root, outdir) {
	const runtimeModules = path.join(outdir, "runtime", "node_modules");
	fs.rmSync(runtimeModules, { recursive: true, force: true }); // remove stale/full runtimes
	fs.cpSync(path.join(root, "node_modules", "typebox"), path.join(runtimeModules, "typebox"), { recursive: true, dereference: true });
	const shimDir = path.join(runtimeModules, "@earendil-works", "pi-ai");
	fs.mkdirSync(shimDir, { recursive: true });
	fs.writeFileSync(path.join(shimDir, "package.json"), JSON.stringify({
		name: "@earendil-works/pi-ai",
		type: "module",
		main: "index.mjs",
		exports: { ".": "./index.mjs" },
	}, null, 2) + "\n");
	fs.writeFileSync(path.join(shimDir, "index.mjs"), [
		"// Deliberately minimal extension shim: schema builders only.",
		"// The real provider clients remain inside the server bundle.",
		"export { Type } from \"typebox\";",
		"",
	].join("\n"));
	return runtimeModules;
}
