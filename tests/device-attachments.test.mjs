// device-attachments.test.mjs — client-side device file attachment gates.
//
// The pure pieces of the device attach funnel: name sanitization, collision suffixes, and the
// read gates (size / type / fatal UTF-8 / control chars). Usage: node tests/device-attachments.test.mjs
// (node ≥24 strips the pure TS module's types).
import { deviceName, uniquePath, readDeviceText, isDeviceTextCandidate, DEVICE_MAX, DEVICE_TOTAL_MAX, PASTE_OFFER_BYTES, utf8Bytes } from "../src/ui/device-attachments.ts";

let passed = 0, failed = 0;
const ok = (cond, name) => { if (cond) { passed++; } else { failed++; console.error("  ✗ " + name); } };
const throws = async (p, name) => { try { await p; failed++; console.error("  ✗ (no throw) " + name); } catch { passed++; } };
const fileOf = (name, body, type = "text/plain") => new File([body], name, { type });

// --- deviceName: sanitize first, cap by code points, never empty ---
ok(deviceName("a/b\\c.ts") === "a_b_c.ts", "path separators become underscores");
ok(deviceName("..hidden") === "hidden", "leading dots stripped (no hidden/..)");
ok(deviceName("   ") === "attachment.txt", "empty falls back");
ok(deviceName(" famouslylong" + "x".repeat(400) + ".ts").length <= 163 * 2, "capped (code points, not UTF-16 units)");
ok(deviceName("emoji🙂name.ts") === "emoji🙂name.ts", "astral chars survive intact (no split pair)");
ok(deviceName("webrtc\x00file.ts") === "webrtc_file.ts", "control chars replaced");

// --- uniquePath: suffix before the extension, skips taken names incl. pending ---
ok(uniquePath("a.ts", []) === "a.ts", "free name kept");
// the EXTENSION must survive (it drives fileFenceLanguage + TEXT_EXT on resend): stem-2.ext
ok(uniquePath("a.ts", ["a.ts"]) === "a-2.ts", "first collision gets stem-2.ext");
ok(uniquePath("a.ts", ["a.ts", "a-2.ts"]) === "a-3.ts", "suffix skips taken -2");
ok(uniquePath("a.ts", ["a.ts", "a-3.ts"]) === "a-2.ts", "gap reused");
ok(uniquePath("pasted-code.ts", ["pasted-code.ts"]) === "pasted-code-2.ts", "multi-dot stem keeps .ts");
ok(uniquePath("/x/y", ["/x/y"]) === "/x/y-2", "no extension → suffix at end");
ok(uniquePath(".gitignore", [".gitignore"]) === ".gitignore-2", "dotfile: suffix at end (dot<=0)");

// --- readDeviceText gates ---
ok(DEVICE_MAX === 256 * 1024 && DEVICE_TOTAL_MAX === 1024 * 1024 && PASTE_OFFER_BYTES === 64 * 1024, "budget constants unchanged");
const big = new File(["x".repeat(DEVICE_MAX + 1)], "big.ts");
await throws(readDeviceText(big), "over 256KiB rejects");
await throws(readDeviceText(fileOf("x.exe", "MZ", "")), "binary extension + no text mime rejects");
await throws(readDeviceText(fileOf("x.bin", "abc", "application/octet-stream")), "non-text mime rejects");
await throws(readDeviceText(fileOf("bad.txt", new Uint8Array([0xff, 0xfe, 0xfd]))), "invalid UTF-8 rejects");
await throws(readDeviceText(fileOf("nul.ts", "a\x00b")), "NUL control char rejects");
await throws(readDeviceText(new File([], "empty.txt")), "empty file rejects");
const good = await readDeviceText(fileOf("code.ts", "const x = 1;\r\nconst y = 2;\r\n", "application/octet-stream"));
ok(good.content === "const x = 1;\r\nconst y = 2;\r\n", "CRLF content preserved verbatim (parser decides)");
ok(good.bytes === 28 && good.path === "code.ts", "bytes = source size (28 = 12+2+12+2), name sanitized");
const extOnly = await readDeviceText(fileOf("no-mime.log", "plain\n"));
ok(extOnly.path === "no-mime.log", "extension alone suffices (mime is a hint)");
const tabOk = await readDeviceText(fileOf("tabs.ts", "a\tb\nc\td\n"));
ok(tabOk.content.includes("\t"), "tabs survive (not control-stripped)");

// --- isDeviceTextCandidate: the SYNC gate (runs before a paste preventDefaults, 6.3-astra P1) ---
ok(isDeviceTextCandidate(fileOf("x.ts", "x", "")) === true, "extension alone suffices (sync)");
ok(isDeviceTextCandidate(fileOf("x.bin", "x", "text/plain")) === true, "text/* mime suffices (sync)");
ok(isDeviceTextCandidate(fileOf("x.exe", "MZ", "")) === false, "binary ext + no mime rejected (sync)");
ok(isDeviceTextCandidate(fileOf("x", "x", "")) === false, "no ext + no mime rejected (sync)");

// --- utf8Bytes: the budget number is UTF-8 bytes, not UTF-16 units ---
ok(utf8Bytes("") === 0 && utf8Bytes("a") === 1, "utf8Bytes basics");
ok(utf8Bytes("🙂") === 4, "astral char = 4 UTF-8 bytes (2 UTF-16 units)");

console.log(`[device-attachments] ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
