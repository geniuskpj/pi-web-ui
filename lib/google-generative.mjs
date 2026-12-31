// google-generative.mjs — minimal native Gemini adapter for TOOL-USING turns.
// No @google/genai SDK: plain chat keeps using pi-ai's OpenAI-compatible client, while
// tool calls/history use generateContent so `thought_signature` survives both directions.
import { createAssistantMessageEventStream, streamSimple } from "@earendil-works/pi-ai/compat";

export const GOOGLE_NATIVE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const textOf = (content) => typeof content === "string" ? content : (content || []).filter((b) => b?.type === "text").map((b) => b.text || "").join("\n");
const hasTools = (messages) => (messages || []).some((m) => m.role === "toolResult" || (Array.isArray(m.content) && m.content.some((b) => b?.type === "toolCall")));
// Native generateContent uses thoughtSignature (camelCase); OpenAI uses thought_signature.
// Accept nested functionCall signatures too, then legacy unsigned calls use the documented
// skip validator fallback rather than failing the whole conversation.
const signatureOf = (part) => part.thoughtSignature ?? part.thought_signature ?? part.functionCall?.thoughtSignature ?? part.functionCall?.thought_signature;
// Discovery may return either `gemini-x` or `models/gemini-x`; the native path needs the short id.
const nativeModelId = (id) => String(id || "").trim().replace(/^models\//i, "");

function functionResponseObject(message) {
	const text = textOf(message.content).trim();
	if (!text) return { result: "" };
	try {
		const parsed = JSON.parse(text);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { result: parsed };
	} catch { return { result: text }; }
}

/** Convert pi messages to Gemini contents without losing per-part signatures. */
export function googleContents(context) {
	const out = [];
	// Parallel tool calls come back as CONSECUTIVE toolResult messages — Gemini
	// wants all parallel functionResponse parts in ONE user turn, not one turn each.
	let toolTurn = null;
	for (const m of context.messages || []) {
		if (m.role === "user") {
			toolTurn = null;
			const parts = [];
			if (typeof m.content === "string") {
				if (m.content.trim()) parts.push({ text: m.content });
			} else {
				for (const b of Array.isArray(m.content) ? m.content : []) {
					if (b?.type === "text" && b.text) parts.push({ text: b.text });
					else if (b?.type === "image" && b.data) parts.push({ inline_data: { mime_type: b.mimeType, data: b.data } });
				}
			}
			if (parts.length) out.push({ role: "user", parts });
		} else if (m.role === "assistant") {
			toolTurn = null;
			const parts = [];
			for (const b of Array.isArray(m.content) ? m.content : []) {
				if (b?.type === "text" && b.text) {
					const part = { text: b.text };
					if (b.thoughtSignature) part.thoughtSignature = b.thoughtSignature;
					parts.push(part);
				} else if (b?.type === "thinking" && b.thinking) {
					const part = { text: b.thinking, thought: true };
					if (b.thoughtSignature) part.thoughtSignature = b.thoughtSignature;
					parts.push(part);
				} else if (b?.type === "toolCall") {
					const part = {
						functionCall: { name: b.name, args: b.arguments && typeof b.arguments === "object" ? b.arguments : {}, ...(b.id ? { id: b.id } : {}) },
					};
					// Gemini 3 requires this on functionCall parts on every following turn.
					// Preserve real signatures when present. For legacy calls created before the
					// adapter (or transferred from another provider) there is no valid signature;
					// Google's documented last-resort value prevents a hard 400 and lets the
					// conversation continue (see docs/thought-signatures).
					part.thoughtSignature = b.thoughtSignature || "skip_thought_signature_validator";
					parts.push(part);
				}
			}
			if (parts.length) out.push({ role: "model", parts });
		} else if (m.role === "toolResult") {
			if (!toolTurn) {
				toolTurn = { role: "user", parts: [] };
				out.push(toolTurn);
			}
			toolTurn.parts.push({
				functionResponse: {
					name: m.toolName,
					response: functionResponseObject(m),
					...(m.toolCallId ? { id: m.toolCallId } : {}),
				},
			});
		} else {
			toolTurn = null;
		}
	}
	return out;
}

function declarations(context) {
	return (context.tools || []).map((t) => ({
		name: t.name,
		description: t.description || t.name,
		// Gemini accepts standard JSON Schema here (mutually exclusive with `parameters`).
		parametersJsonSchema: t.parameters || { type: "object", properties: {} },
	}));
}

async function nativeRequest(model, context, options) {
	const key = options.apiKey;
	if (!key) throw new Error("No API key for provider: google");
	const doFetch = options.fetch || globalThis.fetch;
	const body = {
		contents: googleContents(context),
		generationConfig: {
			...(options.maxTokens ? { maxOutputTokens: options.maxTokens } : {}),
			...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
		},
	};
	if (context.systemPrompt) body.systemInstruction = { parts: [{ text: context.systemPrompt }] };
	const tools = declarations(context);
	if (tools.length) body.tools = [{ functionDeclarations: tools }];
	// Native Gemini API keys use ?key= (OpenAI-compatible uses Bearer instead).
	const url = `${GOOGLE_NATIVE_BASE_URL}/models/${encodeURIComponent(nativeModelId(model.id))}:generateContent?key=${encodeURIComponent(key)}`;
	const res = await doFetch(url, {
		method: "POST",
		headers: { "content-type": "application/json", ...(model.headers || {}) },
		body: JSON.stringify(body),
		signal: options.signal,
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`${res.status}: ${text}`);
	return JSON.parse(text);
}

function pushBlock(stream, block, index) {
	if (block.type === "text") {
		stream.push({ type: "text_start", contentIndex: index, partial: stream.partial });
		stream.push({ type: "text_delta", contentIndex: index, delta: block.text, partial: stream.partial });
		stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: stream.partial });
	} else if (block.type === "thinking") {
		stream.push({ type: "thinking_start", contentIndex: index, partial: stream.partial });
		stream.push({ type: "thinking_delta", contentIndex: index, delta: block.thinking, partial: stream.partial });
		stream.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: stream.partial });
	} else {
		stream.push({ type: "toolcall_start", contentIndex: index, partial: stream.partial });
		stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: stream.partial });
	}
}

export function streamGoogleNative(model, context, options = {}) {
	const stream = createAssistantMessageEventStream();
	const base = {
		role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop", timestamp: Date.now(),
	};
	(async () => {
		try {
			const data = await nativeRequest(model, context, options);
			const candidate = data.candidates?.[0] || {};
			const content = [];
			for (const part of candidate.content?.parts || []) {
				if (part.functionCall) {
					content.push({
						type: "toolCall",
						id: part.functionCall.id || `google-${Date.now()}-${content.length + 1}`,
						name: part.functionCall.name,
						arguments: part.functionCall.args || {},
						...(signatureOf(part) ? { thoughtSignature: signatureOf(part) } : {}),
					});
				} else if (part.thought === true) {
					content.push({ type: "thinking", thinking: part.text || "", ...(signatureOf(part) ? { thoughtSignature: signatureOf(part) } : {}) });
				} else if (typeof part.text === "string") {
					content.push({ type: "text", text: part.text, ...(signatureOf(part) ? { thoughtSignature: signatureOf(part) } : {}) });
				}
			}
			const toolUse = content.some((b) => b.type === "toolCall");
			const reason = candidate.finishReason;
			const stopReason = toolUse ? "toolUse" : reason === "MAX_TOKENS" ? "length" : reason && reason !== "STOP" ? "error" : "stop";
			// Mirror pi-ai's google adapters: cached prompt tokens are a SUBSET of
			// promptTokenCount (not additive), and thoughts tokens are a SUBSET of output.
			const u = data.usageMetadata || {};
			const thoughts = u.thoughtsTokenCount || 0;
			const cached = u.cachedContentTokenCount || 0;
			const usage = {
				input: Math.max(0, (u.promptTokenCount || 0) - cached), output: (u.candidatesTokenCount || 0) + thoughts,
				cacheRead: cached, cacheWrite: 0,
				...(thoughts ? { reasoning: thoughts } : {}),
				totalTokens: u.totalTokenCount || 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			const final = { ...base, content, stopReason, usage, ...(stopReason === "error" ? { errorMessage: `Gemini finishReason: ${reason || "unknown"}` } : {}) };
			stream.push({ type: "start", partial: { ...base, content: [] } });
			content.forEach((block, i) => {
				stream.partial = { ...base, content: content.slice(0, i + 1) };
				pushBlock(stream, block, i);
			});
			stream.push({ type: "done", reason: stopReason, message: final });
			stream.end(final);
		} catch (err) {
			const final = { ...base, stopReason: "error", errorMessage: String(err?.message || err) };
			stream.push({ type: "error", reason: "error", error: final });
			stream.end(final);
		}
	})();
	return stream;
}

/** Plain OpenAI-compatible chat streams normally; any tool turn uses the native adapter. */
export function streamGoogle(model, context, options = {}) {
	if (model.api === "openai-completions" && !(context.tools || []).length && !hasTools(context.messages)) {
		return streamSimple(model, context, options);
	}
	return streamGoogleNative(model, context, options);
}
