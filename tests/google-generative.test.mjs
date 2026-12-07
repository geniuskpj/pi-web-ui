// google-generative.test.mjs — native Gemini tool-call signature round-trip (no SDK).
import { googleContents, streamGoogleNative } from "../lib/google-generative.mjs";

let passed = 0, failed = 0;
const check = (name, ok, extra = "") => {
	if (ok) { passed++; console.log(`  ✓ ${name}${extra ? " — " + extra : ""}`); }
	else { failed++; console.error(`  ✗ ${name}${extra ? " — " + extra : ""}`); }
};
const model = { id: "models/gemini-3.5-flash-lite", api: "openai-completions", provider: "google", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" };
const tools = [{ name: "get_time", description: "Get the current time", parameters: { type: "object", properties: {} } }];
async function run(context, response) {
	const calls = [];
	const fetch = async (url, init) => {
		calls.push({ url, init });
		return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } });
	};
	const stream = streamGoogleNative(model, context, { apiKey: "test-key", fetch });
	const events = [];
	for await (const ev of stream) events.push(ev);
	return { calls, events, final: events.find((e) => e.type === "done")?.message || events.find((e) => e.type === "error")?.error };
}

const first = await run(
	{ messages: [{ role: "user", content: [{ type: "text", text: "Call get_time." }] }], tools },
	{ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "get_time", args: {}, id: "call-1" }, thoughtSignature: "sig-1" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 } },
);
const call = first.final?.content?.find((b) => b.type === "toolCall");
check("native functionCall becomes a toolCall with its thoughtSignature", call?.thoughtSignature === "sig-1", JSON.stringify(call));
check("native usage maps to pi usage", first.final?.usage?.input === 4 && first.final?.usage?.output === 2 && first.final?.usage?.totalTokens === 6);
check("tools use parametersJsonSchema", first.calls[0].init.body.includes("parametersJsonSchema"));
check("native URL strips the discovery `models/` prefix", first.calls[0].url.includes("/models/gemini-3.5-flash-lite:generateContent") && !first.calls[0].url.includes("/models/models/"));
check("toolCall stopReason is toolUse", first.final?.stopReason === "toolUse");

const history = googleContents({
	messages: [
		{ role: "user", content: [{ type: "text", text: "Call get_time." }] },
		{ role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "get_time", arguments: {}, thoughtSignature: "sig-1" }] },
		{ role: "toolResult", toolCallId: "call-1", toolName: "get_time", content: [{ type: "text", text: "12:00" }] },
	],
});
const modelPart = history.find((m) => m.role === "model")?.parts[0];
const responsePart = history.find((m) => m.role === "user" && m.parts[0].functionResponse)?.parts[0];
check("outbound functionCall keeps thoughtSignature (native camelCase)", modelPart?.thoughtSignature === "sig-1", JSON.stringify(modelPart));
check("functionResponse maps name/id/result", responsePart?.functionResponse?.name === "get_time" && responsePart?.functionResponse?.id === "call-1" && responsePart?.functionResponse?.response?.result === "12:00");
const legacyPart = googleContents({ messages: [{ role: "assistant", content: [{ type: "toolCall", id: "old-1", name: "exa_search", arguments: {} }] }] })[0].parts[0];
check("legacy unsigned tool calls use skip_thought_signature_validator", legacyPart?.thoughtSignature === "skip_thought_signature_validator", JSON.stringify(legacyPart));
const nested = await run(
	{ messages: [{ role: "user", content: [{ type: "text", text: "Call get_time." }] }], tools },
	{ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "get_time", args: {}, id: "nested-1", thoughtSignature: "sig-nested" } }] }, finishReason: "STOP" }] },
);
check("nested functionCall signatures are preserved too", nested.final?.content?.[0]?.thoughtSignature === "sig-nested");

const second = await run(
	{ messages: [{ role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "get_time", arguments: {}, thoughtSignature: "sig-1" }] }, { role: "toolResult", toolCallId: "call-1", toolName: "get_time", content: [{ type: "text", text: "12:00" }] }], tools },
	{ candidates: [{ content: { role: "model", parts: [{ text: "It is noon." }] }, finishReason: "STOP" }] },
);
check("second turn sends signature + returns text", second.final?.content?.[0]?.text === "It is noon." && second.calls[0].init.body.includes("thoughtSignature"));
check("text-only response stops normally", second.final?.stopReason === "stop");

console.log(`\n[google-generative] ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
