/**
 * A Claude model as the agent, through the Messages API with the tools as client tools. It keeps its own message
 * history, so every block it returned (thinking included) goes back unchanged. No server-side fallback is set: the
 * eval is of one model, and a refusal is reported as one.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { Model, ToolDef, Turn } from "./harness.js";

// Before the harness stubs `fetch` for the fake swap service.
const realFetch = globalThis.fetch;

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof EFFORTS)[number];

export function claude(
  // The cheapest model by default: one that follows the contract says more than one that would anyway.
  model = process.env.EVAL_MODEL ?? "claude-haiku-5-5",
  effort: Effort = EFFORTS.find(level => level === process.env.EVAL_EFFORT) ?? "medium",
): Model {
  const client = new Anthropic({ fetch: realFetch });
  const messages: Anthropic.MessageParam[] = [];
  let seen = 0;
  return {
    name: `${model} (${effort})`,
    async turn(turns: Turn[], tools: ToolDef[], system?: string) {
      for (const turn of turns.slice(seen)) {
        if (turn.role === "user") messages.push({ role: "user", content: turn.text });
        else if (turn.role === "tool") {
          messages.push({
            role: "user",
            content: turn.results.map(
              (result): Anthropic.ToolResultBlockParam => ({
                type: "tool_result",
                tool_use_id: result.id,
                content: result.text,
              }),
            ),
          });
        }
      }
      const response = await client.messages.create({
        model,
        max_tokens: 16000,
        output_config: { effort },
        ...(system && { system }),
        tools: tools.map(
          (tool): Anthropic.Tool => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
          }),
        ),
        messages,
      });
      messages.push({ role: "assistant", content: response.content });
      // The harness appends this reply and its results before the next turn.
      seen = turns.length + 1;
      const text = response.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
      const calls = response.content.flatMap(block =>
        block.type === "tool_use"
          ? [{ id: block.id, name: block.name, input: (block.input ?? {}) as Record<string, unknown> }]
          : [],
      );
      const ended = response.stop_reason === "end_turn" || response.stop_reason === "tool_use";
      return { text, calls, ...(!ended && { stopped: String(response.stop_reason) }) };
    },
  };
}
