/**
 * system-prompt.mjs — how the WEB agent's system prompt is RESOLVED, and how it is
 * GENERATED when no prompt file exists at all.
 *
 * User question (2026-10-25): "how is the system prompt generated if pi_dir is
 * missing?" Answer, before this module: badly. The resolver returned `undefined`,
 * agent-hub only passes `systemPrompt` when it is truthy, and pi-agent-core has NO
 * built-in preamble — so a deployment without `.pi` (fresh machine, or PI_DIR pointing
 * at a path that does not exist) ran the web agent with NO system prompt: no tool
 * docs, no cwd, no rules. `/api/pi/system` labelled that case "pi default", but
 * nothing injected anything (pi's own builder, `buildSystemPrompt` in
 * packages/coding-agent/src/core/system-prompt.ts, lives in a package this server does
 * not depend on).
 *
 * So the fallback is composed in code, mirroring pi's section model: independently
 * replaceable, XML-tagged sections (`preamble`, `tools`, `rules`, `docs`, `cwd`) —
 * the same rendering pi's `getSystemMessageText` produces — which keeps the door open
 * to structured sections later without touching call sites.
 *
 * Precedence (defined ONCE for both the hub and /api/pi/system):
 *   agentDir/WEB_SYSTEM.md                       (web-only filename, never read by pi's TUI)
 *        > workspaceDir/.pi/SYSTEM.md   (only when the project is trusted)
 *        > agentDir/SYSTEM.md
 *   nothing found → the built-in prompt below.
 *
 * APPEND_SYSTEM.md IS DELIBERATELY NOT READ (user, 2026-10-25: "Make APPEND_SYSTEM.md
 * into WEB_SYSTEM.md and revise code too"). The web prompt is ONE self-contained file:
 * the operator's standing instructions were merged into .pi/WEB_SYSTEM.md, so the web
 * path no longer resolves an append at all. APPEND_SYSTEM.md remains pi's own file and
 * is still honored by pi's CLI/TUI — the two paths no longer overlap.
 */

const P1 = "You are an expert coding assistant running in the pi web UI. You help users by reading files, executing commands, editing code, and writing new files.";
const RULES = [
	"Be concise in your responses",
	"Show file paths clearly when working with files",
	"Use the bash tool for file operations like listing, searching (rg/fd) and finding files",
	"Ask before destructive operations (deleting files, overwriting large files, killing processes)",
];

/**
 * THE TOOLS SECTION (user decision 2026-12-22, revised: "use the previous system prompt format"):
 * the PREVIOUS format — a <tools> block of `- name: description` bullets plus the standing
 * custom-tools line — but GENERATED from the allow-listed session tools instead of hand-maintained,
 * so it can never drift from what the loader actually registered. Accepts tool objects
 * ({name, description}) or plain strings (name only, the old built-in shape). Descriptions are
 * collapsed to one line each so the bullet format stays valid. Shared by BOTH paths (built-in and
 * WEB_SYSTEM.md file) so the two can never drift; an empty list renders just the custom-tools line
 * (honest: nothing is registered).
 */
export function toolBulletsFor(tools) {
	const bullets = (tools || [])
		.map((t) => (typeof t === "string" ? { name: t } : t))
		.filter((t) => t && typeof t.name === "string" && t.name.trim())
		.map((t) => {
			const desc = typeof t.description === "string" ? t.description.replace(/\s+/g, " ").trim() : "";
			return desc ? `- ${t.name}: ${desc}` : `- ${t.name}`;
		});
	// no leading blank when the list is empty: an unregistered deploy renders the custom-tools
	// line directly, not a stray gap (the B2 pin)
	return (bullets.length ? bullets.join("\n") + "\n\n" : "") +
		"In addition to the tools above, you may have access to other custom tools depending on the project.";
}

/** The FULL injected block (the resolver's file path wraps nothing itself, unlike the built-in). */
export function toolSectionFor(tools) {
	return `<tools>\n${toolBulletsFor(tools)}\n</tools>`;
}

/**
 * Compose the built-in web system prompt. Pure (no fs): callers pass what exists.
 * @param {{cwd?:string, workspaceDir?:string, tools?:string[], docsPath?:string|null}} o
 */
export function buildWebSystemPrompt({ cwd, workspaceDir, tools = [], docsPath = null } = {}) {
	const sections = {};
	sections.preamble = P1;
	sections.tools = toolBulletsFor(tools); // the section loop below adds the <tools> wrapper
	sections.rules = RULES.map((r) => `- ${r}`).join("\n");
	if (docsPath) {
		sections.docs = `Pi documentation (read only when the user asks about pi itself):\n- ${docsPath}`;
	}
	const dir = String(cwd || workspaceDir || process.cwd()).replace(/\\/g, "/");
	sections.cwd = dir;
	const out = [sections.preamble];
	for (const [name, content] of Object.entries(sections)) {
		if (name === "preamble" || !content) continue;
		out.push(`<${name}>\n${content}\n</${name}>`);
	}
	return out.join("\n\n");
}

/**
 * Resolve the effective prompt from the prompt files, falling back to the built-in.
 * @param {{agentDir:string, workspaceDir:string, trusted?:boolean,
 *          read:(p:string)=>string|undefined, tools?:string[]|null, docsPath?:string|null}} o
 *   tools: the ACTUAL per-session tool names. null/omitted → the prompt file is returned verbatim
 *   (embedder back-compat); an ARRAY — even empty — appends the one-line tool instruction.
 * @returns {{text:string, source:"file"|"builtin", base:string|null}}
 */
export function resolveSystemPrompt({ agentDir, workspaceDir, trusted = true, read, tools = null, docsPath = null }) {
	const rd = typeof read === "function" ? read : () => undefined;
	const p = (...parts) => [agentDir, ...parts].join("/");
	// APPEND_SYSTEM.md is NOT consulted: the web prompt is WEB_SYSTEM.md alone (the
	// operator's standing instructions live inside it now). Reading pi's append file here
	// was the confusing part — the web path and pi's TUI should not share that file.
	const base =
		rd(p("WEB_SYSTEM.md")) ||
		(trusted ? rd([workspaceDir, ".pi", "SYSTEM.md"].join("/")) : undefined) ||
		rd(p("SYSTEM.md")) ||
		null;
	if (!base) {
		return { text: buildWebSystemPrompt({ cwd: workspaceDir, workspaceDir, tools, docsPath }), source: "builtin", base: null };
	}
	// the file is the whole prompt EXCEPT the tools section: appending it here (astra 2026-12-22,
	// revised to the previous <tools> bullet format per the user) keeps a static tool list in
	// WEB_SYSTEM.md from drifting out of sync with the real, allow-list-filtered session tools —
	// and survives extension hot-reloads, because the section is recomputed from the caller's
	// snapshot on every resolve. A caller that omits `tools` entirely gets the file verbatim
	// (back-compat for embedders).
	if (!Array.isArray(tools)) return { text: base, source: "file", base };
	return { text: `${base}\n\n${toolSectionFor(tools)}`, source: "file", base };
}
