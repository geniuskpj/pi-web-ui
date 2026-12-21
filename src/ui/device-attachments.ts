// device-attachments.ts — the CLIENT side of device file attachments (pure, no deps).
//
// pi-web-ui always attached files that already existed on the SERVER (the workspace picker).
// This module is the smallest honest inverse: a file that lives only on the USER'S DEVICE is
// read as UTF-8 TEXT here, validated, and attached with the EXISTING chip + wire format —
// the prompt carries `--- file: <name> ---` + a fenced block, so the agent, the hub and the
// server never change (review: astra 2026-12-22; design: sol 2026-12-22).
//
// THE LIMITS ARE PRODUCT DECISIONS, NOT TRANSPORT ONES:
//   - per file 256 KiB, total 1 MiB per composer — text rides INLINE in the prompt text, so
//     every byte here is a prompt byte and a WS-frame byte; the WS cap (25MB) is far away, but
//     prompt bloat costs tokens on EVERY turn, not just this one.
//   - text-only: TEXT_EXT/type allowlist + a fatal UTF-8 decode + a control-char scan. MIME and
//     extension are HINTS (a .ts file with a wrong mime must still attach; a .txt full of NULs
//     must not).
//
// The byte budget itself is enforced by the ChatView (reserve before read, release on removal)
// — the same reserve-first pattern as addAttachment; this module only supplies the pure pieces:
// deviceName/uniquePath/readDeviceText/utf8Bytes. Directly node-testable (node ≥24 strips the
// types; see tests/device-attachments.test.mjs).

/** Per-file cap: one device file may inline at most this many raw bytes. */
export const DEVICE_MAX = 256 * 1024;
/** Total cap across ALL device attachments in one composer (committed + reserved). */
export const DEVICE_TOTAL_MAX = 1024 * 1024;
/** A recognized code paste at or above this size is OFFERED as a file chip instead of inlined. */
export const PASTE_OFFER_BYTES = 64 * 1024;

/** Text-ish extensions a device file may carry. Everything else needs an explicit text/* MIME. */
const TEXT_EXT = /\.(?:txt|md|markdown|log|csv|tsv|json|jsonl|ndjson|[cm]?[jt]sx?|py|rb|rs|go|java|kt|swift|c|h|cpp|hpp|cs|sh|bash|zsh|fish|ps1|bat|cmd|html?|css|scss|xml|svg|ya?ml|toml|ini|cfg|conf|sql|diff|patch|env|gitignore|editorconfig)$/i;
/** Control chars that have no business in text — NUL, bell, VT, FS…, DEL. (Tab/LF/CR allowed.) */
const BINARY_CONTROL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

const ENC = new TextEncoder();
/** UTF-8 byte length of a string (the number that maps to wire bytes, not UTF-16 units). */
export const utf8Bytes = (s: string): number => ENC.encode(s).length;

/**
 * Sanitized attachment display name. Sanitizes FIRST, then caps by CODE POINT (a UTF-16
 * .slice(0,160) can split a surrogate pair — astra review): separators and control chars become
 * "_", leading dots go (no hidden files / no `..`), and an empty result falls back. Letters,
 * numbers, marks and symbols (emoji) survive — the name is display + wire marker, never a disk
 * path, so anything that is not a separator/control/C0 is harmless.
 */
export function deviceName(name: string): string {
	const clean = String(name ?? "")
		.replace(/[^\p{L}\p{N}\p{M}\p{S}._ -]/gu, "_")
		.replace(/^\.+/, "")
		.trim();
	const capped = Array.from(clean).slice(0, 160).join("").trim();
	return capped || "attachment.txt";
}

/**
 * First free `<stem>-2`, `<stem>-3`… before the extension: two different device files may carry
 * the same basename, and two pastes both called "pasted-code.ts" must not collide (the existing
 * chip store dedupes by exact path). Sanitized names COLLIDE BY DESIGN — callers pass every
 * taken path (chips + pending reservations).
 */
export function uniquePath(path: string, taken: Iterable<string>): string {
	const set = new Set(taken);
	if (!set.has(path)) return path;
	const dot = path.lastIndexOf(".");
	const stem = dot > 0 ? path.slice(0, dot) : path;
	const ext = dot > 0 ? path.slice(dot) : "";
	for (let n = 2; ; n++) {
		const candidate = `${stem}-${n}${ext}`;
		if (!set.has(candidate)) return candidate;
	}
}

export type DeviceText = { path: string; content: string; bytes: number };

/**
 * SYNCHRONOUS type gate (no read): extension OR text/* MIME. Called BEFORE a paste preventDefaults
 * so a rejected file keeps the native paste (the clipboard content is never swallowed) — the
 * async gates (fatal UTF-8 decode, control chars) stay in readDeviceText, which can only note()
 * after the fact.
 */
export function isDeviceTextCandidate(file: File): boolean {
	return TEXT_EXT.test(file?.name || "") || /^text\//i.test(file?.type || "");
}

/**
 * Read ONE device file as text. Never throws for "unusual content" — throws a USER-READABLE
 * Error for each gate (size, type, decode, control chars) so the composer can note() it.
 * `bytes` is the source file size (the honest budget number — the JS string length is not).
 */
export async function readDeviceText(file: File): Promise<DeviceText> {
	if (!file || !file.size) throw new Error("that file is empty");
	if (file.size > DEVICE_MAX) throw new Error(`"${file.name}" is over 256 KiB — device files inline into the prompt, keep them small`);
	if (!TEXT_EXT.test(file.name) && !/^text\//i.test(file.type || "")) {
		throw new Error(`"${file.name}" does not look like text — supported: code, md, json, csv, log, …`);
	}
	let content: string;
	try {
		content = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
	} catch {
		throw new Error(`"${file.name}" is not valid UTF-8 text`);
	}
	if (BINARY_CONTROL.test(content)) throw new Error(`"${file.name}" contains binary data`);
	return { path: deviceName(file.name), content, bytes: file.size };
}
