import * as fs from "node:fs";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Only the model is scripted: delegation, automatic drain, sessions, and runners are native. */
export default function (pi: ExtensionAPI) {
	pi.registerProvider("nested-drain-fixture", {
		baseUrl: "http://unused.invalid", apiKey: "fixture", api: "openai-completions",
		models: ["reviewer", "arm-a", "arm-b", "persona"].map((id) => ({ id, name: id, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 2048 })),
		streamSimple(model, context, options) {
			const stream = createAssistantMessageEventStream();
			void (async () => {
				const output: AssistantMessage = {
					role: "assistant", api: model.api, provider: model.provider, model: model.id,
					content: [], stopReason: "stop", timestamp: Date.now(),
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				};
				try {
					// Deliberately never inspect tool-result details: the model only gets content.
					const results = context.messages.filter((message) => message.role === "toolResult");
					const textOf = (message: { content: Array<{ type: string; text?: string }> }) => message.content.map((part) => part.text ?? "").join("\n");
					const failed = results.find((message) => message.isError);
					if (failed) throw new Error(`Native fixture tool failed: ${textOf(failed)}`);
					const spawned = results.filter((message) => message.toolName === "subagent" || message.toolName === "subagent_workflow");
					const call = (name: string, args: ToolCall["arguments"], index = 0) => ({ type: "toolCall" as const, id: `${name}_${results.length}_${index}`, name, arguments: args });
					if (model.id === "persona") {
						output.content = [{ type: "text", text: "PERSONA_EVIDENCE" }];
					} else if (!spawned.length) {
						output.content = model.id === "reviewer"
							? [{ type: "text" as const, text: '```js workflow\nreturn await runs.all([{key:"a",agent:"arm-a",task:"Review A"},{key:"b",agent:"arm-b",task:"Review B"}]);\n```' }, call("subagent_workflow", {})]
							: Array.from({ length: model.id === "arm-a" ? 2 : 1 }, (_, index) => call("subagent", { agent: "persona", task: `Inspect the assigned code for ${model.id}` }, index));
					} else {
						for (const launch of spawned) {
							if (!/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/.test(textOf(launch))) throw new Error("Launch did not expose a run id");
						}
						output.content = [{ type: "text", text: `STARTED_${model.id}` }];
					}
					output.stopReason = output.content.some((part) => part.type === "toolCall") ? "toolUse" : "stop";
					fs.appendFileSync(process.env.PI_SUBAGENTS_NATIVE_DRAIN_AUDIT!, JSON.stringify({ model: model.id, content: output.content }) + "\n");
					stream.push({ type: "start", partial: output });
					stream.push({ type: "done", reason: output.stopReason, message: output });
				} catch (error) {
					output.stopReason = options?.signal?.aborted ? "aborted" : "error";
					output.errorMessage = error instanceof Error ? error.message : String(error);
					stream.push({ type: "error", reason: output.stopReason, error: output });
				}
				stream.end();
			})();
			return stream;
		},
	});
}
