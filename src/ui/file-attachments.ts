// file-attachments.ts — the wire format AND the display parser for text files attached in chat.
//
// The model still receives the complete file as `--- file: path ---` + a fenced block. The user
// bubble uses the parser to hide those blocks behind collapsed <details>; this is a VIEW transform
// only. Keeping the serializer beside the parser lets the regression test exercise the real
// producer/consumer seam instead of a hand-written fixture.

export type InlineTextFile = { path: string; content: string };
export type FileAttachmentSegment = {
	type: "file";
	path: string;
	content: string;
	language: string;
};
export type UserMessageSegment = { type: "text"; text: string } | FileAttachmentSegment;

const extensionOf = (path: string) => (path.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();

/** Language hint used by the existing composer wire format (not needed to display the file). */
export function fileFenceLanguage(path: string): string {
	return ({
		ts: "ts", tsx: "tsx", js: "js", jsx: "jsx", py: "python", json: "json", md: "md",
		css: "css", html: "html", yml: "yaml", yaml: "yaml", sh: "bash", bat: "bat", sql: "sql",
		rs: "rust", go: "go", java: "java", c: "c", cpp: "cpp", cs: "csharp",
	} as Record<string, string>)[extensionOf(path)] || "";
}

/**
 * ONE fenced block in the composer wire format. Extracted verbatim from inlineTextAttachments
 * (2026-12-22) so the clipboard parser and the paste-offer strip can fence code with the exact
 * same bytes — a regression test pins this output, so this must stay byte-identical.
 */
export function fenceCode(content: string, language = ""): string {
	// The fence must be longer than EVERY inner backtick run. Keep the historical minimum of
	// four for byte-for-byte wire compatibility. Loop instead of spreading every run into
	// Math.max: a pathological file with ~100k backtick runs must not throw RangeError.
	let longest = 3;
	for (const m of content.matchAll(/`{3,}/g)) longest = Math.max(longest, m[0].length);
	const fence = "`".repeat(longest + 1);
	return `${fence}${language}\n${content}\n${fence}`;
}

/** Append files exactly as the composer always has: the prompt sent to the agent is unchanged. */
export function inlineTextAttachments(prompt: string, files: readonly InlineTextFile[]): string {
	let fullText = prompt;
	for (const f of files) {
		fullText += `\n\n--- file: ${f.path} ---\n\n${fenceCode(f.content, fileFenceLanguage(f.path))}`;
	}
	return fullText;
}

function eolLengthAt(text: string, at: number): number {
	if (text.charCodeAt(at) === 13) return text.charCodeAt(at + 1) === 10 ? 2 : 1;
	return text.charCodeAt(at) === 10 ? 1 : 0;
}

/**
 * Split well-formed composer attachments out of a user message. Ordinary text (including a
 * file-looking marker without its complete fenced block) is returned verbatim and never hidden.
 * Content inside a file is not scanned for further markers: a markdown attachment can itself
 * contain `--- file: … ---` examples without creating phantom attachments.
 */
export function splitFileAttachments(source: string): UserMessageSegment[] {
	const text = String(source ?? "");
	const marker = /^--- file: ([^\r\n]+?) ---\r?$/gm;
	const segments: UserMessageSegment[] = [];
	let cursor = 0;
	let found = false;
	let match: RegExpExecArray | null;

	while ((match = marker.exec(text))) {
		// The producer puts one blank line between the marker and its opening fence.
		let openingAt = marker.lastIndex;
		let n = eolLengthAt(text, openingAt);
		if (!n) continue;
		openingAt += n;
		n = eolLengthAt(text, openingAt);
		if (!n) continue;
		openingAt += n;

		const opening = /(`{3,})([^\r\n`]*)(?:\r\n|\r|\n)/y;
		opening.lastIndex = openingAt;
		const open = opening.exec(text);
		if (!open) continue;

		const fence = open[1];
		const contentAt = opening.lastIndex;
		// Generated fences are always at least four backticks and strictly longer than any inner
		// run, so require a closer of at least that length. That stops a fake hand-typed 3-backtick
		// opening from being closed by an ordinary ``` line inside a later real attachment.
		const closing = new RegExp(`^(` + "`".repeat(Math.max(4, fence.length)) + `+)[\\t ]*\\r?$`, "gm");
		closing.lastIndex = contentAt;
		const close = closing.exec(text);
		if (!close) continue;

		const rawContent = text.slice(contentAt, close.index);
		// The serializer always appends exactly one "\n" before the closer. Strip only that byte:
		// a file whose own content ends in "\r" must keep the "\r" (raw ends "\r\n").
		const content = rawContent.endsWith("\n") ? rawContent.slice(0, -1) : rawContent;
		const before = text.slice(cursor, match.index).replace(/(?:\r\n|\r|\n){2}$/, "");
		if (before && before.trim()) segments.push({ type: "text", text: before });
		segments.push({ type: "file", path: match[1], content, language: open[2] });
		found = true;

		// Leave the closer's EOL for the separator handling below: between two generated files it
		// is the FIRST of the two newlines, not part of the next text segment.
		cursor = closing.lastIndex;
		// Skip the whole body: marker-like lines in an attachment are data, not new blocks.
		marker.lastIndex = cursor;
	}

	if (!found) return [{ type: "text", text }];
	const tail = text.slice(cursor).replace(/^(?:\r\n|\r|\n){1,2}/, "");
	if (tail && tail.trim()) segments.push({ type: "text", text: tail });
	return segments;
}
