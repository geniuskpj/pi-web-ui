// file-attachments.test.mjs — collapsed file attachments in sent user messages.
//
// The parser is driven by the REAL composer serializer: rendering may hide the body behind
// <details>, but the exact text/fence payload sent to the agent must not change.
// Usage: node tests/file-attachments.test.mjs (node ≥23 strips the pure TS module's types).
import { fileFenceLanguage, inlineTextAttachments, splitFileAttachments } from "../src/ui/file-attachments.ts";

let passed = 0, failed = 0;
const check = (name, ok, extra = "") => {
	if (ok) { passed++; console.log(`  ✓ ${name}${extra ? " — " + extra : ""}`); }
	else { failed++; console.error(`  ✗ ${name}${extra ? " — " + extra : ""}`); }
};
const compact = (segments) => segments.map((s) => s.type === "text" ? ["text", s.text] : ["file", s.path, s.content, s.language]);

// ── W) the existing wire format is unchanged ────────────────────────────────
{
	check("W1 no attachments returns the prompt verbatim", inlineTextAttachments("  question\n", []) === "  question\n");
	const wire = inlineTextAttachments("Inspect this", [{ path: "src/a.ts", content: "const x = 1;" }]);
	check("W1 the historical four-backtick fence and language survive", wire === "Inspect this\n\n--- file: src/a.ts ---\n\n````ts\nconst x = 1;\n````", JSON.stringify(wire));
	const inner = inlineTextAttachments("", [{ path: "README.md", content: "before\n```js\nx\n```\nafter" }]);
	check("W2 an inner fence gets a strictly longer outer fence", inner.includes("\n````md\nbefore") && inner.endsWith("\n````"), JSON.stringify(inner.slice(0, 60)));
	check("W2 language mapping is the existing extension map", fileFenceLanguage("x.py") === "python" && fileFenceLanguage("x.yaml") === "yaml" && fileFenceLanguage("x.unknown") === "");
}

// ── P) parsing for the collapsed view ───────────────────────────────────────
{
	const files = [
		{ path: "src/a.ts", content: "const x = 1;\nconsole.log(x);" },
		{ path: "docs/example.md", content: "# Example\n\n--- file: not-an-attachment.md ---\n\n```txt\nexample only\n```" },
	];
	const wire = inlineTextAttachments("Compare these", files);
	const parsed = splitFileAttachments(wire);
	check("P1 prompt and two files are separate display segments", parsed.length === 3 && parsed[0].type === "text" && parsed[1].type === "file" && parsed[2].type === "file", JSON.stringify(compact(parsed)));
	check("P1 ordinary prompt text no longer includes file markers or bodies", parsed[0].type === "text" && parsed[0].text === "Compare these");
	check("P2 every file body round-trips exactly", parsed.filter((s) => s.type === "file").every((s, i) => s.content === files[i].content && s.path === files[i].path));
	check("P2 the markdown body's marker did not create a phantom file", parsed.filter((s) => s.type === "file").length === 2);
	check("P3 fence language is available to the view", parsed[1].type === "file" && parsed[1].language === "ts" && parsed[2].type === "file" && parsed[2].language === "md");

	const only = splitFileAttachments(inlineTextAttachments("", [{ path: "empty.txt", content: "" }]));
	check("P3 an attachment-only message has no empty text bubble", only.length === 1 && only[0].type === "file" && only[0].content === "", JSON.stringify(compact(only)));
	const trailing = splitFileAttachments(inlineTextAttachments("", [{ path: "lines.txt", content: "one\n" }]));
	check("P4 a file's own trailing newline is preserved", trailing[0].type === "file" && trailing[0].content === "one\n", JSON.stringify(trailing[0]));
	const bareCr = splitFileAttachments(inlineTextAttachments("", [{ path: "old-mac.txt", content: "a\r" }]));
	check("P4b a file ending in bare CR keeps the CR (only the wire LF is removed)", bareCr[0].type === "file" && bareCr[0].content === "a\r", JSON.stringify(bareCr[0]));
	const wsOnly = splitFileAttachments("\n\n" + inlineTextAttachments("", [{ path: "x.txt", content: "body" }]) + "\n\n\n");
	check("P4c whitespace-only separator text does not become an empty bubble segment", wsOnly.length === 1 && wsOnly[0].type === "file", JSON.stringify(compact(wsOnly)));
	const manyRuns = "````\n".repeat(50000) + "x";
	const many = inlineTextAttachments("", [{ path: "pathological.md", content: manyRuns }]);
	check("P5 many backtick runs do not throw RangeError and produce a longer fence", many.includes("`".repeat(5)) && splitFileAttachments(many)[0].content === manyRuns);
	const tail = splitFileAttachments(inlineTextAttachments("before", [files[0]]) + "\n\nafter");
	check("P4 ordinary text after a block remains visible", tail.length === 3 && tail[2].type === "text" && tail[2].text === "after", JSON.stringify(compact(tail)));
}

// ── D) degradation: never hide ordinary or malformed user text ──────────────
{
	const plain = "hello\n--- file: just-prose.txt ---\nwithout a fence";
	check("D1 plain/marker-like prose stays verbatim", JSON.stringify(compact(splitFileAttachments(plain))) === JSON.stringify([["text", plain]]));
	const unterminated = "look\n\n--- file: bad.ts ---\n\n````ts\nno closing fence";
	check("D2 an unterminated block stays verbatim instead of swallowing the message", splitFileAttachments(unterminated)[0].text === unterminated);
	const crlf = inlineTextAttachments("look", [{ path: "win.txt", content: "one\r\ntwo" }]);
	const win = splitFileAttachments(crlf);
	check("D3 CRLF file content is preserved exactly through the real serializer", win.length === 2 && win[0].text === "look" && win[1].type === "file" && win[1].content === "one\r\ntwo", JSON.stringify(compact(win)));
	check("D4 non-string/null-ish input degrades to harmless text", splitFileAttachments(null)[0].text === "null" || splitFileAttachments(null)[0].text === "");
}

console.log(`\n[file-attachments] ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
