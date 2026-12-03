/**
 * Every action tool's input as it is registered, for decisions built outside a connection: a failure's next call is
 * checked against these, as the tools a full connection serves.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ActionError } from "../../services/shared/errors.js";
import { registerBridgeTools } from "../bridge.js";
import { type FailureContext, type ToolInputs, errorDecision } from "../decisions/errors.js";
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
  registerTokenTools(recorder, ["swap", "bridge"]);
  recorded = schemas;
  return schemas;
}

/** The tools of a connection that serves them all. */
export const allInputs: ToolInputs = tool => toolSchemas()[tool];

/** `errorDecision` on a connection that serves every tool, unless `context` says otherwise. */
export const decideError = (
  error: ActionError,
  context: Omit<FailureContext, "inputs"> & Partial<FailureContext>,
): Decision => errorDecision(error, { inputs: allInputs, ...context });
