/**
 * Every action tool's input as it is registered, for decisions built outside a connection: a failure's next call is
 * checked against these, as the tools a full connection serves.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ActionError, Product } from "../../services/shared/errors.js";
import { registerBridgeTools } from "../bridge.js";
import { type FailureContext, type ToolInputs, errorDecision } from "../decisions/errors.js";
import { registerLeverageTools } from "../leverage.js";
import { registerMoneyMarketTools } from "../moneyMarket.js";
import type { Decision } from "../nextAction.js";
import { registerSwapTools, registerTokenTools } from "../swap.js";

let recorded: Record<string, z.ZodObject<z.ZodRawShape>> | undefined;

/** Each tool's input schema, strict: an argument the tool doesn't take is refused. */
export function toolSchemas(): Record<string, z.ZodObject<z.ZodRawShape>> {
  if (recorded) return recorded;
  const schemas: Record<string, z.ZodObject<z.ZodRawShape>> = {};
  const recorder = {
    registerTool: (name: string, config: { inputSchema: z.ZodRawShape }) => {
      schemas[name] = z.object(config.inputSchema).strict();
    },
  } as unknown as McpServer;
  registerSwapTools(recorder);
  registerBridgeTools(recorder);
  registerLeverageTools(recorder);
  registerMoneyMarketTools(recorder);
  registerTokenTools(recorder, ["swap", "bridge", "moneyMarket"]);
  recorded = schemas;
  return schemas;
}

/** The tools of a connection that serves them all. */
export const allInputs: ToolInputs = tool => toolSchemas()[tool];

/**
 * A tool's own toolset, as its module names it; a token tool's is the swap's, unless its `for` says the bridge's or the
 * money market's.
 */
const productOf = (tool: string, args: Record<string, unknown>): Product =>
  tool.startsWith("sodax_bridge_") || args.for === "bridge"
    ? "bridge"
    : tool.startsWith("sodax_mm_") || args.for === "moneyMarket"
      ? "moneyMarket"
      : tool.startsWith("sodax_leverage_")
        ? "leverage"
        : "swap";

/** `errorDecision` on a connection that serves every tool, unless `context` says otherwise. */
export const decideError = (
  error: ActionError,
  context: Omit<FailureContext, "inputs" | "product"> & Partial<FailureContext>,
): Decision => errorDecision(error, { inputs: allInputs, product: productOf(context.tool, context.args), ...context });
