// clipboard-code.test.mjs — the clipboard code parser: recognize, strip artifacts, abstain.
//
// The parser only SUGGESTS — the composer offers before any content-changing transform — so the
// contract pinned here is: confident code → {content, lang, cleanup}; anything ambiguous or
// oversized → undefined (native paste). Usage: node tests/clipboard-code.test.mjs
// (node ≥24 strips the pure TS module's types).
import { parseClipboardCode } from "../src/ui/clipboard-code.ts";

let passed = 0, failed = 0;
const ok = (cond, name) => { if (cond) { passed++; } else { failed++; console.error("  ✗ " + name); } };
const eq = (got, want, name) => ok(JSON.stringify(got) === JSON.stringify(want), name + (JSON.stringify(got) !== JSON.stringify(want) ? ` — got ${JSON.stringify(got)} want ${JSON.stringify(want)}` : ""));

// --- space gutters: sequential + one class → stripped ---
// Stripping gutters CHANGES content ⇒ cleanup=true ⇒ the composer must OFFER it (never silent,
// astra). cleanup=false is reserved for the byte-identical case (clean code, no artifacts).
const g1 = parseClipboardCode("1  const a = 1;\n2  const b = 2;\n3  return a + b;");
ok(!!g1 && g1.cleanup === true && g1.lang === "js" && g1.content === "const a = 1;\nconst b = 2;\nreturn a + b;", "space gutters stripped, cleanup=true (offered)");
eq(g1 && g1.content.split("\n")[1], "const b = 2;", "body keeps its own content");

// --- colon + arrow gutters ---
const g2 = parseClipboardCode("10: def f():\n11: def g():\n12:     return 1");
ok(!!g2 && g2.cleanup === true && g2.lang === "py" && g2.content === "def f():\ndef g():\n    return 1", "colon gutters: delimiter = ':' + ONE space, code indent survives");
const g3 = parseClipboardCode("1→let x = 1\n2→let y = 2");
ok(!!g3 && g3.cleanup === true && g3.content === "let x = 1\nlet y = 2", "arrow gutters");
// clean recognized code (no artifacts): content byte-identical → cleanup=false → auto-fenceable
const clean = parseClipboardCode("const x = 1;\nconst y = x + 1;\nrender(x + y);");
ok(!!clean && clean.cleanup === false && clean.lang === "js", "clean code: cleanup=false (auto-fenceable)");
// mixed delimiter classes → abstain (never half-strip)
eq(parseClipboardCode("1  const a\n2: const b"), undefined, "mixed gutter classes abstain");
// skipped / repeated numbers → abstain
eq(parseClipboardCode("1  const a\n3  const b"), undefined, "non-sequential numbers abstain");
eq(parseClipboardCode("1  const a\n1  const b"), undefined, "repeated numbers abstain");
// gutter-looking line that is really prose: numbered list with no code evidence
eq(parseClipboardCode("1  First item of a list\n2  Second item here\n3  Third item continues"), undefined, "numbered prose list abstains");
// prose with digit-prefixed sentences
eq(parseClipboardCode("123 4 567 is a number\n227 8 901 follows\n333 4 100 ends"), undefined, "'123 4 567' prose abstains");

// --- shell prompts: every nonblank line must carry the prompt ---
const s1 = parseClipboardCode("$ git status\n$ npm test\n$ node -v");
ok(!!s1 && s1.lang === "sh" && s1.content === "git status\nnpm test\nnode -v", "shell transcript stripped");
const s2 = parseClipboardCode("PS C:\\dev> cd src\nPS C:\\dev\\src> ls");
ok(!!s2 && s2.lang === "powershell" && s2.content === "cd src\nls", "powershell prompts stripped");
eq(parseClipboardCode("git status\nnpm test"), undefined, "bare commands (no prompt) abstain");
eq(parseClipboardCode("$ git status\ncasual sentence"), undefined, "mixed prompt/prose abstains");
eq(parseClipboardCode("$ one line"), undefined, "single prompted line abstains (needs ≥2)");

// --- code evidence without artifacts: recognized → fenced later, content untouched ---
const c1 = parseClipboardCode("const x = 1;\nconst y = x + 1;\nif (y > 2) {\n  x = 0;\n}");
ok(!!c1 && c1.cleanup === false && c1.content.includes("const x = 1;"), "clean code recognized, content untouched");
ok(c1 && (c1.lang === "js" || c1.lang === "ts"), "clean code tagged js/ts");
// function/def/class definitions MUST parse (user report: these pastes fell through to native text)
const fn = parseClipboardCode("function hello() {\n  console.log(\"hi\");\n}");
ok(!!fn && fn.cleanup === false && fn.lang === "js", "function definition block recognized");
const df = parseClipboardCode("def greet(name):\n    print(name)\n    return True");
ok(!!df && df.cleanup === false && df.lang === "py", "python def block recognized");
const cls = parseClipboardCode("class Foo {\n  bar() {}\n}");
ok(!!cls && cls.cleanup === false, "class block recognized (bar() {} alone scored no shape)");
eq(parseClipboardCode("This is plain prose. It has sentences.\nAnother line of prose follows here."), undefined, "prose abstains");

// --- shebang: physical line 0, column 0 ONLY ---
const sh = parseClipboardCode("#!/usr/bin/env python3\nprint('x')\nprint('y')");
ok(!!sh && sh.lang === "py", "shebang at line 0 col 0 wins");
const shIndented = parseClipboardCode("  #!/usr/bin/env python3\nprint('x')\nprint('y')");
ok(!shIndented || shIndented.lang !== "py" || shIndented.cleanup === true, "indented shebang is NOT shebang evidence at col 0");

// --- fenced input: never touched ---
eq(parseClipboardCode("```js\nconst x = 1;\n```"), undefined, "already-fenced paste abstains");
eq(parseClipboardCode("text\n~~~\ncode\n~~~"), undefined, "tilde-fenced paste abstains");

// --- CRLF / lone CR: normalization is a TRANSFORM → cleanup=true (offered, not silent) ---
const crlf = parseClipboardCode("1  const a = 1;\r\n2  const b = 2;\r\n");
ok(!!crlf && crlf.cleanup === true && crlf.content === "const a = 1;\nconst b = 2;\n", "CRLF gutters: stripped AND normalized, offered");
const crOnly = parseClipboardCode("const a = 1;\rconst b = 2;\r");
ok(!!crOnly && crOnly.cleanup === true && crOnly.content === "const a = 1;\nconst b = 2;\n", "lone CR normalized (sol's split left it inside lines)");

// --- zero-width space: leading stripped as an artifact; embedded SURVIVES ---
const zw = parseClipboardCode("\u200bconst a = 1;\n\u200bconst b = 2;");
ok(!!zw && zw.cleanup === true && zw.content === "const a = 1;\nconst b = 2;", "ZWSP prefixes stripped, offered");
// embedded ZWSP survives (astra: never strip embedded) — needs real code evidence besides,
// since \u200b sits outside \w and breaks OPEN/SHAPE anchoring on the same line
const zwEmbed = parseClipboardCode("const x = 1; // note\u200bhere\nconst y = 2; // more\u200b");
ok(!!zwEmbed && zwEmbed.content.includes("\u200b"), "embedded ZWSP survives (astra: never strip embedded)");

// --- trailing whitespace preserved ---
const tw = parseClipboardCode("1  const a = 1;   \n2  const b = 2;  \t\n");
ok(!!tw && tw.content === "const a = 1;   \nconst b = 2;  \t\n", "trailing whitespace preserved (astra #2)");
const twPlain = parseClipboardCode("const a = 1;   \nconst b = 2;  \t\nrender(a + b);");
ok(!!twPlain && twPlain.cleanup === false && twPlain.content.includes("1;   "), "trailing WS on clean code: preserved, no offer needed");

// --- budgets bound the WORK ---
eq(parseClipboardCode("x".repeat(256 * 1024 + 1)), undefined, "byte cap abstains");
eq(parseClipboardCode("x\r".repeat(20001)), undefined, "lone-CR line-count cap abstains (sol #7)");
let manyLines = "";
for (let i = 0; i < 20001; i++) manyLines += "const a = 1;\n";
eq(parseClipboardCode(manyLines), undefined, "line-count cap abstains");
eq(parseClipboardCode("const a = 1;\n" + "z".repeat(8193) + "\nconst b = 2;"), undefined, "per-line cap abstains");

// --- punctuation-only lines do not qualify a block (astra #4: no bare [;{}]) ---
eq(parseClipboardCode("}\n}\n};\n)\n{\n("), undefined, "punctuation soup abstains");

// --- blanks inside a listing are preserved verbatim ---
const gb = parseClipboardCode("1  const a = 1;\n\n2  const b = 2;\n");
ok(!!gb && gb.content === "const a = 1;\n\nconst b = 2;\n", "blank lines preserved");

console.log(`[clipboard-code] ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
