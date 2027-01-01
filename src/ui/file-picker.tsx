// Workspace file explorer (user request): tab layout — left pane (30%) lists
// files with modified time, right pane previews the clicked file's contents.
// Selecting = "Attach" (button in the preview head) or checkbox multi-select
// with a batch bar. Server endpoints: /api/ws/files (listing) + /api/ws/file
// (text or base64 image). Dotfiles hidden + dotfile paths 403 server-side;
// paths are workspace-relative ("/"-separated).
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import hljs from "highlight.js";
import { escapeHtml, renderMarkdown } from "./markdown.js"; // .md previews render (sanitized), not raw text
// per-line rendering (user report 2026-10-28): a real box per source line so a search hit
// is a `[data-line]` scroll/highlight TARGET — for code AND prose (prose has no <pre>, the
// old band could not exist there at all). hljs spans crossing newlines are re-opened per
// line by the splitter. See src/ui/line-split.ts + tests/line-split.test.mjs.
import { splitHljsLines, codeLinesHtml } from "./line-split.js";

// CONTENT SEARCH (user request 2026-10-28: "find for the file viewer"): the left pane gets a
// second input that runs ripgrep on the SERVER (`GET /api/ws/search` — argv-only, .gitignore
// honored, capped; see lib/rg-json.mjs) over the current directory. Results are grouped by
// file; clicking one opens the preview AT that line (the band is positioned by line height,
// so the syntax-highlighted <pre> stays exactly as it was).
type SearchHit = { line: number; text: string; col: number; matchLen: number };
type SearchResult = { dir: string; files: Array<{ path: string; matches: SearchHit[] }>; total: number; truncated: boolean; elapsedMs: number; error?: string };

export interface PickedFile {
	path: string;
	name: string;
	kind: "text" | "image";
	content?: string; // text kind
	base64?: string; // image kind
	mimeType?: string;
	size: number;
}

interface Entry {
	name: string;
	dir: boolean;
	size: number;
	mtime: number;
}

interface Preview {
	kind: "text" | "image";
	content?: string;
	base64?: string;
	mimeType?: string;
	size: number;
	truncated?: boolean;
}

const MAX_TEXT = 512 * 1024; // inline cap on the client side (server caps at 8MB)
const LAST_DIR_KEY = "pi.filePickerDir"; // remember the last-visited dir across sessions
const PREVIEW_TRUNCATE = 120000; // DOM-light preview; full content still attaches (≤512KB)
const PROSE_EXT = new Set(["md", "markdown", "txt", "log"]);

/** preview syntax highlighting: extension → highlight.js language id (user request:
 *  js/python/known code files). Everything not listed → escaped plain text. */
const CODE_LANG: Record<string, string> = {
	js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
	ts: "typescript", tsx: "typescript",
	py: "python", pyw: "python",
	json: "json", jsonc: "json",
	css: "css", scss: "scss", less: "less",
	html: "xml", htm: "xml", xml: "xml", svg: "xml",
	md: "markdown", markdown: "markdown",
	yml: "yaml", yaml: "yaml",
	sh: "bash", bash: "bash", zsh: "bash", ps1: "powershell", bat: "dos", cmd: "dos",
	c: "c", h: "c", cpp: "cpp", cc: "cpp", hpp: "cpp", cs: "csharp", java: "java",
	rs: "rust", go: "go", php: "php", rb: "ruby", swift: "swift", kt: "kotlin",
	sql: "sql", toml: "ini", ini: "ini", cfg: "ini", env: "ini", diff: "diff", patch: "diff",
};
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

/** Mark the query inside a search-result line (case-insensitive, first occurrence).
 *  The ONLY <mark> in this file — the syntax-highlighted preview is never rewritten. */
function markLine(text: string, q: string) {
	const t = String(text || "");
	if (!q) return t;
	const i = t.toLowerCase().indexOf(q.toLowerCase());
	if (i < 0) return t;
	return (
		<>
			{t.slice(0, i)}
			<mark>{t.slice(i, i + q.length)}</mark>
			{t.slice(i + q.length)}
		</>
	);
}

function toggleCheckedIn(setter: (fn: (prev: Set<string>) => Set<string>) => void, key: string) {
	setter((prev) => {
		const next = new Set(prev);
		if (next.has(key)) next.delete(key);
		else next.add(key);
		return next;
	});
}

/** middle truncation keeps the extension visible (sonnet round) */
function truncName(name: string, max = 34): string {
	if (name.length <= max) return name;
	return name.slice(0, max - 10) + "…" + name.slice(-9);
}

function isProse(name: string): boolean {
	return PROSE_EXT.has((name.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase());
}

function fmtSize(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtTime(ms: number): string {
	try {
		return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
	} catch {
		return "";
	}
}

export function FilePickerDialog({
	open,
	initialFile,
	onPick,
	onDeviceFiles,
	onClose,
}: {
	open: boolean;
	/** workspace-relative path — opens the explorer with this file previewed (user request) */
	initialFile?: string | null;
	onPick: (file: PickedFile) => void;
	/** device files picked from THIS browser (2026-12-22): read as text + attached by the ChatView */
	onDeviceFiles?: (files: File[]) => void;
	onClose: () => void;
}) {
	// ONE 📎 entry point (astra B1): [Workspace | This device] segmented INSIDE the dialog —
	// the composer keeps a single phone-sized button, and paste/drop bypass the dialog anyway.
	const [panel, setPanel] = useState<"workspace" | "device">("workspace");
	const [path, setPath] = useState<string | null>(null); // current dir, workspace-relative
	const [entries, setEntries] = useState<Entry[]>([]);
	const [error, setError] = useState("");
	const [loading, setLoading] = useState(false);
	const [filter, setFilter] = useState("");
	// ONE search box, two MODES (sonnet review 2026-10-28: two stacked inputs with no stated
	// relationship were the core "not good" complaint). Name = client-side filename filter,
	// Contents = the server-side rg search; switching preserves each query.
	const [mode, setMode] = useState<"name" | "contents">("name");
	const [busy, setBusy] = useState("");
	const [sel, setSel] = useState<Entry | null>(null); // previewed file (right pane)
	const [selPath, setSelPath] = useState<string | null>(null); // FULL workspace path of `sel` (search can open a file outside `path`)
	const [preview, setPreview] = useState<Preview | null>(null);
	const [attached, setAttached] = useState<Set<string>>(new Set()); // full paths attached this open
	const [checked, setChecked] = useState<Set<string>>(new Set()); // multi-select (full paths)
	const previewCache = useRef(new Map<string, Preview>());
	const loadGen = useRef(0);
	const selectGen = useRef(0);
	// (astra chat3/file-picker review B-02, P0): attach work is ASYNC (fetchPreview per file) but the
	// dialog component survives close (`if (!open) return null` only hides it) — a batch attach kept
	// running after close/dir-change and called onPick for a DEAD dialog, so files from the previous
	// message landed in the NEXT one. Every open→close cycle and every directory load invalidates it.
	const openGen = useRef(0);
	const inputRef = useRef<HTMLInputElement>(null);
	// content search (server-side rg) + the line the preview must jump to
	const [sq, setSq] = useState("");
	const [sres, setSres] = useState<SearchResult | null>(null);
	const [searching, setSearching] = useState(false);
	const searchAbort = useRef<AbortController | null>(null);
	const [targetLine, setTargetLine] = useState<number | null>(null);
	const [hitWarn, setHitWarn] = useState<string | null>(null);
	const codeRef = useRef<HTMLDivElement>(null);
	const proseRef = useRef<HTMLDivElement>(null);
	// which pane the jump must scroll (assigned during render, read by the effect)
	const previewIsCodeRef = useRef(false);

	// Escape closes (dialog parity)
	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [open, onClose]);

	// (neon S1) the !open bump lives in a post-paint effect — an unmount while open must
	// invalidate too, or a fetchPreview resolving after unmount can still call onPick
	useEffect(() => () => { openGen.current += 1; }, []);
	const load = async (target?: string | null, opts?: { fallbackRoot?: boolean }): Promise<Entry[]> => {
		const gen = ++loadGen.current;
		openGen.current += 1; // (B-02) a directory change invalidates any in-flight attach batch too
		setLoading(true);
		setError("");
		setFilter(""); // a stale filter makes folders look empty after nav (grok p8)
		setEntries([]);
		setSel(null);
		setPreview(null);
		setChecked(new Set()); // selections are per-directory
		try {
			const q = target ? "?path=" + encodeURIComponent(target) : "";
			const r = await fetch("/api/ws/files" + q, { signal: AbortSignal.timeout(10000) });
			const d = await r.json();
			if (gen !== loadGen.current) return []; // superseded by a newer nav
			if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
			setPath(d.path);
			setEntries(d.entries || []);
			try {
				localStorage.setItem(LAST_DIR_KEY, d.path || ""); // remember for next open
			} catch {
				/* quota */
			}
			return d.entries || [];
		} catch (err) {
			if (gen !== loadGen.current) return [];
			if (opts?.fallbackRoot && target) {
				return await load(null); // saved dir vanished → root
			}
			setError(String((err as Error).message || err));
			return [];
		} finally {
			if (gen === loadGen.current) setLoading(false);
		}
	};

	// default into ws/ on first open (user request: "show files in ws/") — one
	// round-trip, no root flash; afterwards remember last dir
	const openPicker = async () => {
		let saved: string | null = null;
		try {
			saved = localStorage.getItem(LAST_DIR_KEY);
		} catch {
			/* quota */
		}
		await load(saved !== null ? saved : "ws", { fallbackRoot: true });
	};

	useEffect(() => {
		if (!open) {
			openGen.current += 1; // invalidate any in-flight attach batch (B-02)
			setAttached(new Set());
			previewCache.current.clear();
			searchAbort.current?.abort();
			setSq("");
			setSres(null);
			setTargetLine(null);
			return;
		}
		if (initialFile) {
			// view mode (user request): open the explorer AT this file — load its
			// parent dir, then select + preview it (fresh dir passed explicitly —
			// first-click bug fix)
			const parent = initialFile.split("/").slice(0, -1).join("/") || null;
			const name = initialFile.split("/").pop() || "";
			void (async () => {
				const list = await load(parent, { fallbackRoot: false });
				const entry = list.find((e) => e.name === name && !e.dir);
				if (entry) await select(entry, parent);
				else setError(`file not found: ${initialFile}`);
			})();
		} else {
			void openPicker();
		}
		setTimeout(() => inputRef.current?.focus(), 50);
	}, [open, initialFile]);

	// CONTENT SEARCH — IMPERATIVE (not a deps-array effect). Measured in the live app
	// (2026-10-28): a `useEffect(..., [sq, path, open])` ran with a STALE closure one value
	// behind (`deps: ["markLine"]` while the state was already "markLineZ", Preact commits
	// hook `_args` at diff time and the afterPaint flush invokes the previous render's
	// callback) — so the search fired for the WRONG query, or not at all. Doing the debounce
	// in the event handler removes the whole class of staleness. Same fix as the chat find
	// bar. The server owns the caps (400 matches, 20/file, 5s) and kills rg on disconnect.
	const searchTimer = useRef<any>(null);
	const pathRef = useRef<string | null>(path);
	pathRef.current = path;
	const runSearch = async (q: string) => {
		searchAbort.current?.abort();
		const ac = new AbortController();
		searchAbort.current = ac;
		setSearching(true);
		const dir = pathRef.current;
		try {
			const r = await fetch(`/api/ws/search?q=${encodeURIComponent(q)}${dir ? `&dir=${encodeURIComponent(dir)}` : ""}`, { signal: ac.signal });
			const j = await r.json().catch(() => null);
			if (ac.signal.aborted) return;
			if (!r.ok || !j) throw new Error(j?.error || `search failed (${r.status})`);
			setSres(j);
		} catch (err: any) {
			if (ac.signal.aborted) return;
			setSres({ dir: dir || "", files: [], total: 0, truncated: false, elapsedMs: 0, error: String(err?.message || err) });
		} finally {
			if (!ac.signal.aborted) setSearching(false);
		}
	};
	/** Query input → debounce (300ms) + fire. A blank query clears the result list. */
	const onSearchQuery = (v: string) => {
		setSq(v);
		clearTimeout(searchTimer.current);
		const q = v.trim();
		if (!q) { searchAbort.current?.abort(); setSres(null); setSearching(false); return; }
		searchTimer.current = setTimeout(() => { void runSearch(q); }, 300);
	};
	/** Switching to Contents runs the query already in the box (no retyping). */
	const setSearchMode = (m: "name" | "contents") => {
		setMode(m);
		if (m !== "contents") return;
		const q = sq.trim();
		if (!q) return;
		clearTimeout(searchTimer.current);
		searchTimer.current = setTimeout(() => { void runSearch(q); }, 0);
	};

	/** Open a search hit: preview that file (even outside the current dir) and land on its line. */
	const jumpTo = async (relPath: string, line: number) => {
		const name = relPath.split("/").pop() || relPath;
		const gen = ++selectGen.current;
		setError("");
		setTargetLine(null);
		setHitWarn(null);
		setSel({ name, dir: false, size: 0, mtime: 0 });
		setSelPath(relPath);
		setPreview(null);
		const p = await fetchPreview(relPath);
		if (gen !== selectGen.current) return;
		if (!p) return;
		setPreview(p);
		setSel({ name, dir: false, size: p.size || 0, mtime: 0 });
		// TRUNCATION (sonnet review): the preview stops at 120k chars — a hit past that point
		// cannot be shown, and silently landing at the end of the file is a lie
		const total = p.kind === "text" ? (p.content || "").split("\n").length : 0;
		if (p.kind !== "text") return; // image/binary: open it, no line to jump to
		if (line > total) {
			setHitWarn(`line ${line} is past the ${total}-line preview (file truncated at 120k chars) — attach the file to read it in full`);
			return;
		}
		setTargetLine(line);
	};

	/** Scroll a line into view inside whichever pane is rendered (code or prose). The element
	 *  IS the line (`[data-line]`), so this is exact — no line-height arithmetic. */
	useEffect(() => {
		if (targetLine == null) return;
		const root = previewIsCodeRef.current ? codeRef.current : proseRef.current;
		const el = root?.querySelector(`[data-line="${targetLine}"]`) as HTMLElement | null;
		if (el) el.scrollIntoView({ block: "center" });
	}, [targetLine, preview]);

	// pure fetch+cache — no pane state (used by select AND batch attach)
	const fetchPreview = async (key: string): Promise<Preview | null> => {
		const cached = previewCache.current.get(key);
		if (cached) return cached;
		try {
			const r = await fetch("/api/ws/file?path=" + encodeURIComponent(key), { signal: AbortSignal.timeout(20000) });
			const d = await r.json();
			if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
			const p: Preview =
				d.kind === "image"
					? { kind: "image", base64: d.base64, mimeType: d.mimeType, size: d.size }
					: {
							kind: "text",
							content: String(d.content || ""),
							size: d.size,
							truncated: String(d.content || "").length > PREVIEW_TRUNCATE,
						};
			previewCache.current.set(key, p);
			return p;
		} catch (err) {
			setError(String((err as Error).message || err));
			return null;
		}
	};

	const select = async (entry: Entry, dirOverride?: string | null) => {
		// dirOverride: callers that hold a FRESH dir (initialFile effect) pass it —
		// the closure `path` is stale until the next render (first-click bug)
		const base = dirOverride !== undefined ? dirOverride : path;
		const key = (base ? base + "/" : "") + entry.name;
		// text files >512KB: cannot be previewed usefully nor inlined (grok p8);
		// images preview fine up to the 8MB server cap
		if (entry.size > MAX_TEXT && !IMAGE_EXT.test(entry.name)) {
			setError(`text file too large to preview or inline (>512KB): ${entry.name}`);
			return;
		}
		setError("");
		const gen = ++selectGen.current;
		setSel(entry);
		setSelPath(key);
		setTargetLine(null); // a plain click clears any search jump
		setPreview(null);
		const p = await fetchPreview(key);
		if (gen !== selectGen.current) return; // superseded
		if (p) setPreview(p);
	};

	/** Attach the PREVIEWED file by its full path (search can open a file from another dir,
	 *  so `path + "/" + sel.name` is not always the file's path). */
	const attachSel = async () => {
		if (!sel || !selPath) return;
		const myGen = openGen.current;
		const p = await fetchPreview(selPath);
		if (openGen.current !== myGen) return; // closed mid-attach (B-02) — attachSel owns no busy/checked state
		if (!p) return;
		if (p.kind === "text" && (p.size || 0) > MAX_TEXT) {
			setError(`text file too large to inline (>512KB): ${sel.name}`);
			return;
		}
		onPick({ path: selPath, name: sel.name, kind: p.kind, content: p.content, base64: p.base64, mimeType: p.mimeType, size: p.size });
		setAttached((prev) => new Set(prev).add(selPath));
	};

	/** Multi-select batch attach (user request): sequential fetch+attach per file. */
	const attachChecked = async () => {
		if (!checked.size) return;
		const myGen = openGen.current; // (B-02)
		setBusy(`attaching ${checked.size}…`);
		const list = entries.filter((e) => checked.has(path ? path + "/" + e.name : e.name));
		let ok = 0;
		// (neon S1) invalidate = ALSO clear busy/checked: on a mid-batch directory change the
		// dialog STAYS OPEN, and an early bare `return` stranded it on "attaching N…" forever
		const invalidate = () => { setBusy(""); setChecked(new Set()); };
		for (const e of list) {
			const key = path ? path + "/" + e.name : e.name;
			const p = await fetchPreview(key);
			if (openGen.current !== myGen) { invalidate(); return; } // closed (or reopened/naved) mid-batch
			if (!p) continue;
			if (p.kind === "text" && (p.size || 0) > MAX_TEXT) continue;
			onPick({ path: key, name: e.name, kind: p.kind, content: p.content, base64: p.base64, mimeType: p.mimeType, size: p.size });
			setAttached((prev) => new Set(prev).add(key));
			ok++;
		}
		if (openGen.current !== myGen) { invalidate(); return; } // closed during the last await
		setChecked(new Set());
		setBusy("");
		if (ok) setError("");
	};

	if (!open) return null;

	// breadcrumbs from the workspace-relative path
	const crumbs: Array<{ label: string; target: string | null }> = [{ label: "workspace", target: null }];
	if (path) {
		const parts = path.split("/").filter(Boolean);
		let acc = "";
		for (const part of parts) {
			acc = acc ? acc + "/" + part : part;
			crumbs.push({ label: part, target: acc });
		}
	}
	const shown = entries
		.filter((e) => !filter || e.name.toLowerCase().includes(filter.toLowerCase()))
		.sort((a, b) =>
			a.dir === b.dir
				? a.dir
					? a.name.localeCompare(b.name) // dirs: name asc
					: b.mtime - a.mtime // files: recently modified first
				: a.dir
					? -1
					: 1,
		);
	const selName = selPath || (sel ? (path ? path + "/" + sel.name : sel.name) : "");
	const searchMode = mode === "contents" && sq.trim().length > 0;

	// text preview → syntax-highlighted code view (or prose flow, no gutter)
	const previewText = preview && preview.kind === "text" ? (preview.content || "").slice(0, PREVIEW_TRUNCATE) : "";
	const previewIsCode = !!preview && preview.kind === "text" && !isProse(sel?.name || "");
	const isMarkdownFile = !!sel && /\.(?:md|markdown)$/i.test(sel.name);
	const codeExt = sel ? (sel.name.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase() : "";
	const codeLang = CODE_LANG[codeExt];
	previewIsCodeRef.current = previewIsCode;
	// PER-LINE html (once per file, and once per jump so the hit line can carry its class —
	// a jump is user-initiated, and ONE innerHTML write keeps it a single layout pass)
	const codeLines = useMemo(() => {
		if (!previewIsCode) return [] as string[];
		if (codeLang && hljs.getLanguage(codeLang)) {
			try {
				return splitHljsLines(hljs.highlight(previewText, { language: codeLang, ignoreIllegals: true }).value);
			} catch {
				return splitHljsLines(escapeHtml(previewText));
			}
		}
		return splitHljsLines(escapeHtml(previewText));
	}, [previewIsCode, previewText, codeLang]);
	const codeHtml = useMemo(() => codeLinesHtml(codeLines, targetLine), [codeLines, targetLine]);
	const proseLines = useMemo(() => (previewIsCode ? [] : previewText.split("\n")), [previewIsCode, previewText]);
	const gutterLines = previewIsCode ? codeLines.length : 0;
	// the open file's hits → the in-preview "n / m in file" stepper (sonnet review)
	const fileMatches = useMemo(() => {
		if (!sres || !selPath) return [] as SearchHit[];
		return sres.files.find((f) => f.path === selPath)?.matches || [];
	}, [sres, selPath]);
	// MARKDOWN RENDERING (user request 2026-12-22): .md previews render through the SAME sanitized
	// pipeline as chat messages (marked + hljs + DOMPurify) instead of raw per-line text. Two
	// deliberate fallbacks to the raw prose view: (1) a search-hit list is open — the hit stepper
	// scrolls per-line (data-line) and rendered markdown has no line mapping; (2) huge files —
	// marked+DOMPurify on the 512KB preview cap would jank the dialog open.
	const MARKDOWN_RENDER_MAX = 256 * 1024;
	const mdHtml = useMemo(() => {
		if (!preview || preview.kind !== "text" || !isMarkdownFile) return null;
		if (fileMatches.length > 0 || (preview.size || 0) > MARKDOWN_RENDER_MAX) return null;
		try { return renderMarkdown(previewText); } catch { return null; }
	}, [preview, isMarkdownFile, fileMatches.length, previewText]);
	const hitIndex = targetLine == null ? -1 : fileMatches.findIndex((m) => m.line === targetLine);
	const stepHit = (delta: number) => {
		if (!fileMatches.length) return;
		const next = hitIndex < 0 ? 0 : (hitIndex + delta + fileMatches.length) % fileMatches.length;
		setTargetLine(fileMatches[next].line);
	};

	return (
		<div class="pw-overlay" onClick={onClose}>
			<div class="pw-dialog pw-file-dialog" onClick={(e) => e.stopPropagation()}>
				<div class="pw-dialog-head">
					<span>Workspace files</span>
					<span class="pw-file-quick">
						<button type="button" class="pw-mini-btn" onClick={() => void load(null)} title="Workspace root">
							root
						</button>
						<button type="button" class="pw-mini-btn" onClick={() => void load("ws")} title="ws/ — your projects">
							ws
						</button>
						<button type="button" class="pw-dialog-close" onClick={onClose} title="Close">
							✕
						</button>
					</span>
				</div>
				<div class="pw-panel-toggle" role="tablist" aria-label="Attachment source">
					<button type="button" class={"pw-mini-btn" + (panel === "workspace" ? " pw-panel-on" : "")} onClick={() => setPanel("workspace")}>Workspace</button>
					<button type="button" class={"pw-mini-btn" + (panel === "device" ? " pw-panel-on" : "")} onClick={() => setPanel("device")}>This device</button>
				</div>
				{/* workspace selections survive panel switches: HIDDEN, never unmounted (astra B1) */}
				<div class="pw-ws-body" style={{ display: panel === "workspace" ? undefined : "none" }}>
				<div class="pw-file-crumbs">
					{crumbs.map((c) => (
						<span key={c.target || "root"}>
							{c.target !== null && <span class="pw-crumb-sep">{"\u203a"}</span>}
							<button class="pw-crumb" onClick={() => void load(c.target)} title={c.target || "workspace root"}>
								{c.label}
							</button>
						</span>
					))}
				</div>
				{/* ONE box + a Name/Contents mode switch (sonnet review): the two stacked inputs
				    had no visible relationship, and the old ✕-less box made it hard to get back */}
				<div class="pw-search-bar">
					<span class="pw-search-ico" aria-hidden="true">{mode === "name" ? "🗂" : "🔍"}</span>
					<input
						ref={inputRef}
						class="pi-input pw-search-input"
						type="search"
						placeholder={mode === "name" ? "Filter by name…" : `Find in ${path || "workspace"}… (file contents, rg)`}
						value={mode === "name" ? filter : sq}
						aria-label={mode === "name" ? "Filter files by name" : "Find in file contents"}
						onInput={(e) => { const v = (e.target as HTMLInputElement).value; if (mode === "name") setFilter(v); else onSearchQuery(v); }}
						onKeyDown={(e) => {
							if (e.key === "Escape" && (filter || sq)) { e.stopPropagation(); e.preventDefault(); setFilter(""); onSearchQuery(""); return; }
							if (mode === "contents" && e.key === "Enter") {
								e.preventDefault();
								// walk the open file's hits; with nothing open, open the first result
								if (fileMatches.length) stepHit(e.shiftKey ? -1 : 1);
								else { const first = sres?.files[0]; if (first?.matches[0]) void jumpTo(first.path, first.matches[0].line); }
							}
						}}
					/>
					{(filter || sq) ? (
						<button type="button" class="pw-search-clear" title="Clear" onClick={() => { setFilter(""); onSearchQuery(""); }}>✕</button>
					) : null}
					<div class="pw-search-modes" role="group" aria-label="Search mode">
						<button
							type="button"
							class={"pw-search-mode" + (mode === "name" ? " pw-search-mode-on" : "")}
							title="Filter the file list by name (client-side)"
							onClick={() => setSearchMode("name")}
						>Name</button>
						<button
							type="button"
							class={"pw-search-mode" + (mode === "contents" ? " pw-search-mode-on" : "")}
							title="Search inside file contents (ripgrep on the server)"
							onClick={() => setSearchMode("contents")}
						>Contents</button>
					</div>
				</div>
				{error && (
					<div class="pw-note pw-note-destructive" style={{ padding: "0 16px" }}>
						{error}
					</div>
				)}
				<div class="pw-file-panes">
					<div class="pw-file-list">
					{searchMode ? (
						<div class="pw-search-results">
							<div class="pw-search-status">
								{searching
									? "searching…"
									: sres
										? `${sres.total} match${sres.total === 1 ? "" : "es"} in ${sres.files.length} file${sres.files.length === 1 ? "" : "s"} · ${sres.elapsedMs}ms${sres.truncated ? " · truncated" : ""}`
										: ""}
								{sres?.error ? <span class="pw-find-err"> · {sres.error}</span> : null}
							</div>
							{sres && !searching && sres.files.length === 0 && !sres.error ? <div class="pw-empty">No match for “{sq.trim()}” here.</div> : null}
							{(sres?.files || []).map((f) => (
								<div key={f.path} class="pw-search-file">
									<button type="button" class="pw-search-path" title={f.path} onClick={() => void jumpTo(f.path, f.matches[0]?.line || 1)}>
										{f.path}
										<span class="pw-search-count">{f.matches.length}</span>
									</button>
									{f.matches.map((m, i) => (
										<button
											type="button"
											class={"pw-search-hit" + (selPath === f.path && targetLine === m.line ? " pw-search-hit-active" : "")}
											key={i}
											title={`open ${f.path} at line ${m.line}`}
											onClick={() => void jumpTo(f.path, m.line)}
										>
											<span class="pw-search-ln">{m.line}</span>
											<span class="pw-search-text">{markLine(m.text, sq.trim())}</span>
										</button>
									))}
								</div>
							))}
						</div>
					) : (
					<>
						{loading && <div class="pw-empty">Loading…</div>}
						{!loading && shown.length === 0 && !error && filter && (
							<div class="pw-empty">
								No matches for “{filter}”.{" "}
								<button type="button" class="pw-empty-action" onClick={() => setFilter("")}>
									Clear filter
								</button>
							</div>
						)}
						{!loading && shown.length === 0 && !error && !filter && <div class="pw-empty">No files here.</div>}
						{shown.map((e) => {
							const key = path ? path + "/" + e.name : e.name;
							const isChecked = checked.has(key);
							return (
								<div
									key={e.name}
									role="button"
									tabIndex={0}
									class={"pw-file-row" + (sel?.name === e.name ? " pw-file-sel" : "") + (isChecked ? " pw-file-checked" : "")}
									onClick={() => (e.dir ? void load(key) : void select(e))}
									onKeyDown={(ev) => {
										if (ev.key === "Enter" || ev.key === " ") {
											ev.preventDefault();
											(ev.currentTarget as HTMLElement).click();
										}
									}}
									title={e.dir ? "Open folder" : "Click to preview · checkbox adds to batch attach"}
								>
									{!e.dir && (
										<span class="pw-file-checkbox-col">
											<input
												type="checkbox"
												checked={isChecked}
												aria-label={`Select ${e.name}`}
												onClick={(ev) => ev.stopPropagation()}
												onChange={() => toggleCheckedIn(setChecked, key)}
											/>
										</span>
									)}
									<span class="pw-file-icon" aria-hidden="true">
										{e.dir ? "\u{1F4C1}" : "\u{1F4C4}"}
									</span>
									<span class="pw-file-main">
										<span class="pw-file-name" title={e.name}>
											{truncName(e.name)}
											{attached.has(key) && <span class="pw-file-attached"> ✓</span>}
										</span>
										{!e.dir && (
											<span class="pw-file-meta">
												{fmtSize(e.size)} · {fmtTime(e.mtime)}
											</span>
										)}
									</span>
								</div>
							);
						})}
					</>
					)}
					</div>
					<div class="pw-file-preview">
						{busy ? (
							<div class="pw-empty">Loading {busy}…</div>
						) : !preview || !sel ? (
							<div class="pw-preview-empty">
								<div class="pw-preview-empty-title">No file selected</div>
								<div class="pw-preview-empty-sub">Click a file on the left to preview it</div>
							</div>
						) : (
							<>
								<div class="pw-preview-head">
									<span class="pw-preview-name" title={selName}>
										{sel.name}
									</span>
									<span class="pw-preview-size">{fmtSize(preview.size)}</span>
									<button
										type="button"
										class="pw-send"
										disabled={preview.kind === "text" && (preview.size || 0) > MAX_TEXT}
										title={preview.kind === "text" && (preview.size || 0) > MAX_TEXT ? "text files >512KB cannot be inlined" : "Attach to message"}
										onClick={() => void attachSel()}
									>
										{attached.has(selName) ? "Attach again" : "Attach"}
									</button>
								</div>
								{/* IN-FILE MATCH STEPPER (sonnet review): the open file's hits, walkable without
								    going back to the result list; ✕ just clears the highlight */}
								{fileMatches.length > 0 ? (
									<div class="pw-preview-toolbar">
										<span class="pw-preview-toolbar-count">
											{hitIndex >= 0 ? `${hitIndex + 1} / ${fileMatches.length}` : `${fileMatches.length}`} match{fileMatches.length === 1 ? "" : "es"} in file
										</span>
										<button type="button" class="pw-preview-nav" title="Previous match in this file (Shift+Enter)" onClick={() => stepHit(-1)}>▲</button>
										<button type="button" class="pw-preview-nav" title="Next match in this file (Enter)" onClick={() => stepHit(1)}>▼</button>
										<button type="button" class="pw-preview-nav pw-preview-nav-close" title="Clear the highlight" onClick={() => { setTargetLine(null); setHitWarn(null); }}>✕</button>
									</div>
								) : null}
								{hitWarn ? (
									<div class="pw-preview-warn" role="alert">
										<span>⚠ {hitWarn}</span>
										<button type="button" class="pw-preview-nav" title="Dismiss" onClick={() => setHitWarn(null)}>✕</button>
									</div>
								) : null}
								{preview.kind === "image" ? (
									<div class="pw-preview-imgwrap">
										<img class="pw-preview-img" src={`data:${preview.mimeType};base64,${preview.base64}`} alt={sel.name} />
									</div>
								) : mdHtml ? (
									// rendered markdown — no gutter, no per-line elements (the search stepper
									// deliberately falls back to the raw prose view above when hits exist)
									<div class="pw-md pw-preview-md" dangerouslySetInnerHTML={{ __html: mdHtml }} />
								) : isProse(sel.name) ? (
									// prose (md/txt/log): humanist flow, no gutter — but still ONE ELEMENT PER LINE,
									// so a content-search hit is scrollable and highlightable here too (it was not:
									// the old band lived in the code <pre> and prose has none)
									<div class="pw-preview-prose" ref={proseRef}>
										{proseLines.map((text, i) => (
											<div
												key={i}
												class={"pw-prose-line" + (i + 1 === targetLine ? " pw-prose-line-hit" : "")}
												data-line={i + 1}
											>
												{text || "\u00a0"}
											</div>
										))}
										{preview.truncated ? <div class="pw-code-trunc">… preview truncated — attach the file for the full content</div> : null}
									</div>
								) : (
									// syntax-highlighted code view (user request) with a sticky line-number
									// gutter; per-line boxes keep gutter/code aligned (same line-height, and a
									// min-height so even an empty line still occupies its row)
									<div class="pw-preview-codewrap">
										<pre class="pw-code-gutter" aria-hidden="true">
											{Array.from({ length: gutterLines }, (_, i) => i + 1).join("\n")}
										</pre>
										<div class="pw-code-html" ref={codeRef} dangerouslySetInnerHTML={{ __html: codeHtml }} />
									</div>
								)}
							</>
						)}
					</div>
				</div>
				</div>
				{panel === "device" && (
					<div class="pw-device-panel">
						<p class="pw-device-hint">Attach a TEXT file from this device (code, md, json, csv, log, …). It rides inline in the prompt — 256 KiB per file, 1 MiB total.</p>
						<label class="pw-device-pick">
							<input
								type="file"
								multiple
								onChange={(e) => {
									const input = e.currentTarget;
									const files = Array.from(input.files ?? []);
									if (files.length && onDeviceFiles) onDeviceFiles(files);
									input.value = ""; // the same file can be picked again
								}}
							/>
							Choose files…
						</label>
					</div>
				)}
				{checked.size > 0 && (
					<div class="pw-attach-bar">
						<span class="pw-attach-count">{checked.size} selected</span>
						<button type="button" class="pw-mini-btn" onClick={() => setChecked(new Set())}>
							clear
						</button>
						<button type="button" class="pw-send" disabled={busy !== ""} onClick={() => void attachChecked()}>
							Attach {checked.size}
						</button>
					</div>
				)}
			</div>
		</div>
	);
}
