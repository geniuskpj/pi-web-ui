// clipboard-code.ts — clipboard CODE parsing for the composer (pure, regex-only, no deps).
//
// When a paste looks like CODE, normalize the common copy artifacts and optionally route it to
// a file chip instead of the textarea:
//   - editor line-number gutters   `123  code` · `123: code` · `123→code`
//   - terminal prompts             `$ cmd` · `PS C:\dir> cmd`
//   - zero-width-space prefixes, CRLF / lone-CR line endings
// Everything here is CONSERVATIVE and OFFERED, never silent: the parser only suggests — the
// composer asks before any content-changing transform (the paste-offer strip in chat.tsx) and
// auto-inserts ONLY the formatting-only case (content byte-identical to the raw paste, wrapped
// in a fence). Weak evidence ⇒ abstain (return undefined) ⇒ the paste stays native prose.
//
// REVIEW NOTES BAKED IN (astra 2026-12-22, reconciled with sol's draft):
//   - shebang counts ONLY at physical line 0, column 0 — an indented or later `#!` is data;
//   - a shell transcript requires EVERY nonblank line to carry the same prompt style; there is
//     deliberately NO command-word list (a bare `git …` proves nothing);
//   - gutters: numbers at column 0, strictly sequential, and the SAME delimiter class on every
//     gutter line; mixed classes or skipped numbers ⇒ abstain (never half-strip);
//   - trailing whitespace is PRESERVED (it can be meaningful — astra);
//   - `cleanup` is EXACTLY `content !== raw` (astra): any CRLF/lone-CR normalization or stripped
//     artifact sets it, which is what routes the paste through the OFFER instead of auto-insert;
//   - budgets bound the WORK, not just the verdict (astra B4-1): byte cap, line-count cap and a
//     per-line cap are checked BEFORE heavy scanning so a giant paste can never stall the UI;
//   - `\w` is ASCII — unicode identifiers simply score lower (conservative abstains, never
//     false positives).
// Node-testable via type stripping: tests/clipboard-code.test.mjs imports this file directly.

import { DEVICE_MAX, utf8Bytes } from "./device-attachments.ts";

export type ParsedCode = { content: string; lang: string; cleanup: boolean };

/** Line-count budget: over this, the paste is bulk, not code — abstain. */
const MAX_LINES = 20000;
/** Per-line budget: over this, one line alone could dominate the scan — abstain. */
const MAX_LINE_CHARS = 8192;

/** Gutter delimiter CLASSES: the first gutter line fixes the class, all others must match.
 *  The colon class strips ":" plus exactly ONE whitespace — the canonical `NN: code` delimiter —
 *  so the code's own indentation beyond it SURVIVES (a greedy `[ \t]+` would eat it, astra #3).
 *  The space/arrow classes cannot draw that line and strip their whole run (offered, never
 *  silent — the composer asks before applying). */
const GUTTER_CLASSES: ReadonlyArray<{ name: string; re: RegExp }> = [
	{ name: "colon", re: /^(\d{1,7}): / }, // canonical "NN: code" — literal space (astra/sol)
	{ name: "arrow", re: /^(\d{1,7})[ \t]*→[ \t]*/ },
	{ name: "space", re: /^(\d{1,7})[ \t]{2,}/ },
];
const PROMPT_RE = /^(?:\$ |PS [A-Za-z]:\\[^>\r\n]*> )/;
const ZWSP = "\u200b";
/** An already-fenced paste is what the user meant — never touch it. */
const FENCED = /(?:^|\n)[ \t]*(?:`{3,}|~{3,})/;
const OPEN_RE = /^(?:export\s+)?(?:const|let|var|function|class|interface|type|def|import|from)\s+\w/;
/** Structural shapes only — NO bare trailing `[;{}]` (punctuation alone proves nothing, astra).
 *  A declaration keyword opening a block ("class Foo {", "interface Bar {") counts too — without
 *  it a class definition abstained and the paste fell through to native text (user report). */
const SHAPE_RE = /^(?:[\w.$]+(?:\[[^\]]+\])?\s*(?:=(?!=)|\([^)]*\)\s*[;{]?$)|(?:if|for|while)\s*[( ]|\b(?:class|interface|enum|struct|impl)\b[^;\n]*\{[ \t]*$)/;
const LANG: ReadonlyArray<readonly [string, RegExp]> = [
	["ts", /^(?:export\s+)?(?:interface|type)\s+\w|^(?:const|let)\s+\w+\s*:/],
	["js", /^(?:export\s+)?(?:const|let|function)\s+\w|=>/],
	["py", /^(?:async\s+)?def\s+\w+\(.*:\s*$|^from\s+\w+\s+import\s/],
];

function shebangLang(line0: string): string {
	if (!/\bpython(?:3(?:\.\d+)?)?\b/.test(line0)) {
		if (/\b(?:ba|da|z|k)?sh\b/.test(line0)) return "sh";
		if (/\bnode\b/.test(line0)) return "js";
		return "";
	}
	return "py";
}

/**
 * Parse ONE clipboard text paste. Returns undefined when there is no confident code reading
 * (prose, mixed artifacts, budget overflow, already-fenced text). On success `content` is the
 * normalized body, `lang` a fence tag ("" = untagged fence), `cleanup` whether content differs
 * from the raw paste (⇒ the composer must OFFER, not auto-insert).
 */
export function parseClipboardCode(raw: string): ParsedCode | undefined {
	const text = String(raw ?? "");
	// BUDGET FIRST (astra B4-1): bound the work before any split/scan. The line count must be a
	// LOGICAL-line scan (CRLF and lone CR both break lines) — counting \n alone let lone-CR
	// input bypass the budget (sol #7).
	if (!text || text.length > DEVICE_MAX || utf8Bytes(text) > DEVICE_MAX) return undefined;
	let lineCount = 1;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c === 10 || (c === 13 && text.charCodeAt(i + 1) !== 10)) {
			if (++lineCount > MAX_LINES) return undefined;
		}
	}
	// CRLF AND lone CR both normalize (sol only split \r\n, which left stray \r inside lines —
	// astra #2); the normalization is a transform, so it trips `cleanup` and is OFFERED.
	const hasCR = text.includes("\r");
	// the already-fenced check must see NORMALIZED line breaks too — a fence after a lone-CR
	// break was invisible to /(?:^|\n)/ (sol #7)
	const forFence = hasCR ? text.replace(/\r\n?/g, "\n") : text;
	if (FENCED.test(forFence)) return undefined;
	const lines = hasCR ? text.split(/\r\n?|\n/) : text.split("\n");
	// Shebang evidence lives at PHYSICAL line 0, column 0 — not "first nonblank body" (astra #5).
	const shebang = lines[0].startsWith("#!") ? shebangLang(lines[0]) : "";

	const bodies: string[] = [];
	const scores = LANG.map(() => 0);
	let nonblank = 0, opens = 0, shapes = 0, indented = 0;
	let style: string | null = null;   // artifact kind of the first nonblank line: number/$/P/zw/""
	let gutterClass: string | null = null;
	let uniform = true, previous = -1;

	for (const line of lines) {
		if (line.length > MAX_LINE_CHARS) return undefined; // per-line budget, before any regex
		if (!line.trim()) { bodies.push(line); continue; }  // blanks preserved verbatim
		let kind = "", strip = 0, num = -1, cls: string | null = null;
		if (/^\d{1,7}/.test(line)) {                        // numbers at column 0 only
			for (const g of GUTTER_CLASSES) {
				const m = g.re.exec(line);
				if (m) { kind = "number"; num = Number(m[1]); cls = g.name; strip = m[0].length; break; }
			}
		}
		if (!kind) {
			const p = PROMPT_RE.exec(line);
			if (p) { kind = p[0].startsWith("$") ? "$" : "P"; strip = p[0].length; }
		}
		if (!kind && line.startsWith(ZWSP)) { kind = "zw"; strip = 1; }
		if (style === null) style = kind;
		else if (kind !== style) uniform = false;           // one artifact style per paste
		if (kind === "number") {
			if (gutterClass === null) gutterClass = cls;
			else if (gutterClass !== cls) uniform = false;  // one delimiter class only (astra #3)
			if (previous >= 0 && num !== previous + 1) uniform = false; // strictly sequential
			previous = num;
		}
		const body = strip ? line.slice(strip) : line;
		bodies.push(body);
		const s = body.trim();
		nonblank++;
		if (OPEN_RE.test(s)) opens++;
		if (SHAPE_RE.test(s)) shapes++;
		if (/^[ \t]/.test(body) && /[=():;{}]/.test(s)) indented++;
		for (let i = 0; i < LANG.length; i++) if (LANG[i][1].test(s)) scores[i]++;
	}

	if (!nonblank || !uniform) return undefined;
	const shell = (style === "$" || style === "P") && nonblank >= 2;
	if ((style === "$" || style === "P") && !shell) return undefined;
	if (style && nonblank < 2) return undefined;
	// CODE EVIDENCE: a transcript, a shebang, or enough declarations/shapes/indentation. A
	// numbered PROSE list has no evidence and abstains here — the biggest false-positive guard.
	if (!shell && !shebang && !(opens && (shapes || opens >= 2)) &&
			!(shapes >= 2 && (indented || shapes * 2 > nonblank))) return undefined;

	const best = Math.max(...scores);
	const lang = shebang || (shell
		? (style === "$" ? "sh" : "powershell")
		: best > 0 && scores.filter((n) => n === best).length === 1 ? LANG[scores.indexOf(best)][0] : "");
	const content = bodies.join("\n");
	return { content, lang, cleanup: hasCR || content !== text };
}
