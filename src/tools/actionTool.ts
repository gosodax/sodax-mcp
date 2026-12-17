/**
 * The template every swap and bridge tool shares: zod input (the SDK validates it before
 * the handler runs), structured output with a `status` and its decision (`nextAction`,
 * `terminal`, `outcome`, and the `nextStep` sentence that says the same), and failures
 * returned as `{ status: "error", error: { code, message }, ...decision }` with `isError`.
 * Failures are returned, never thrown, so no caller input reaches analytics (which
 * records a thrown error's message). Every result carries the call's `requestId`, the
 * `request.id` of its log records, for the user to quote when asking for help.
 */

import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ShapeOutput, ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { callerKeyHash, getRequestContext } from "../services/requestContext.js";
import { alertOperator } from "../services/shared/alerts.js";
import { ALERTED_CODES, ActionError, type Product } from "../services/shared/errors.js";
import { screenSecrets } from "../services/shared/secrets.js";
import { markFailure } from "../services/toolFailure.js";
import { moduleOf, registerAppTool } from "../services/toolRegistry.js";
import { TOKEN_PURPOSE, isTokenPurpose } from "../services/toolsets.js";
import { TtlCache } from "../services/ttlCache.js";
import { type ToolInputs, errorDecision } from "./decisions/errors.js";
import { type ActionToolName, type Decision, OUTCOMES } from "./nextAction.js";
import { nextActionField } from "./nextActionSchema.js";

type ActionOutput = Record<string, unknown> & { status: string } & Decision;

/** The toolset an action tool belongs to: where it's counted and alerted from. */
export interface ActionModule {
  module: Product;
}

const SWAP_MODULE: ActionModule = { module: "swap" };

/** An action tool's annotations: a read, a prepare (a new build each call) or a follow (safe to call again). */
export const HINTS = {
  read: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  prepare: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  follow: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
} as const satisfies Record<string, ToolAnnotations>;

// When each caller's call, by tool and arguments, first failed in a way that is retried: its decision ends the
// retries past a bound (`errorDecision`). A success clears it; a restart retries for that bound once more. Kept a
// little past the longest wait a failure may name (an hour), so the call that comes back after it finds its clock.
const failingSince = new TtlCache(70 * 60 * 1000, 10_000);

/** Test only. */
export function clearFailingSince(): void {
  failingSince.clear();
}

// Each connection's action tools and their inputs, as registered: what a failure's next call may name and take.
const servedInputs = new WeakMap<McpServer, Map<string, z.ZodObject<z.ZodRawShape>>>();

/** The inputs of the action tools `server` serves, by name. */
export function inputsOf(server: McpServer): ToolInputs {
  return tool => servedInputs.get(server)?.get(tool);
}

/**
 * Every result's contract, errors included, and nothing more: each object passes other fields through, so a new
 * field can't fail the SDK's output check (which replaces the whole result). `nextAction` names its type here and
 * points to its full shape (`nextActionSchema`), which the resources serve rather than every client's `tools/list`.
 */
const ACTION_OUTPUT = z
  .object({
    status: z.string(),
    nextAction: nextActionField,
    terminal: z.boolean(),
    outcome: z.enum(OUTCOMES).optional(),
    nextStep: z.string(),
  })
  .passthrough();

export function registerActionTool<Args extends ZodRawShapeCompat>(
  server: McpServer,
  name: ActionToolName,
  description: string,
  input: Args,
  annotations: ToolAnnotations,
  run: (args: ShapeOutput<Args>) => Promise<ActionOutput>,
  /** Where the tool is counted and alerted from, and how its failures are worded. */
  { module }: ActionModule = SWAP_MODULE,
): void {
  /**
   * The toolset a call is for: the tool's own, but a token tool serves every toolset, and its `for` may name another
   * one's token list than its own module takes.
   */
  const productOf = (args: ShapeOutput<Args>): Product => {
    const named = (args as { for?: unknown }).for;
    return isTokenPurpose(named) && named !== TOKEN_PURPOSE[module] ? named : module;
  };
  /** A failure as the tool returns it; `bug` (what was thrown) also makes its "Tool call" record the error. */
  const callKey = (args: ShapeOutput<Args>) => `${callerKeyHash()}:${name}:${JSON.stringify(args)}`;
  /** How long this call has failed in a way that is retried, from the first such failure. */
  const failingFor = (failure: ActionError, args: ShapeOutput<Args>): number => {
    if (!failure.retryable) return 0;
    const now = Date.now();
    const first = failingSince.get<number>(callKey(args)) ?? now;
    failingSince.set(callKey(args), first);
    return now - first;
  };

  const failed = (failure: ActionError, args: ShapeOutput<Args>, bug?: unknown): CallToolResult => {
    if (ALERTED_CODES.includes(failure.code)) {
      // ActionError messages here are fixed text; an unexpected error is named by its class only.
      const reason =
        bug === undefined || bug instanceof ActionError
          ? failure.message
          : bug instanceof Error
            ? bug.name
            : typeof bug;
      // Per chain too: one chain's config or builds going wrong doesn't silence another's.
      const chainKey = failure.details?.chainKey;
      void alertOperator(`${productOf(args)}_error`, {
        tool: name,
        code: failure.code,
        reason,
        chainKey: typeof chainKey === "string" ? chainKey : undefined,
      });
    }
    const out = { error: { ...failure.details, code: failure.code, message: failure.message } };
    const decision = errorDecision(failure, {
      tool: name,
      product: productOf(args),
      args,
      inputs: inputsOf(server),
      failingForMs: failingFor(failure, args),
    });
    const result = toResult({ status: "error", ...out, ...decision }, true);
    // A bug's "Tool call" record is the error, with its class and stack (never its message: SDK and viem errors can
    // carry what the agent sent).
    return bug === undefined ? result : markFailure(result, { code: failure.code, thrown: bug });
  };

  const handler = async (args: ShapeOutput<Args>): Promise<CallToolResult> => {
    let output: ActionOutput;
    try {
      // After the SDK's zod check, before the handler's own validation, an upstream call or a log.
      screenSecrets(args, productOf(args));
      output = await run(args);
      failingSince.delete(callKey(args));
    } catch (error) {
      if (error instanceof ActionError) return failed(error, args);
      return failed(new ActionError("INTERNAL", "The tool failed unexpectedly."), args, error);
    }
    // Checked before the SDK would swap it for text: a result outside the contract, or one JSON can't carry (a
    // bigint, say), is a bug, recorded as one.
    const broken = (thrown?: unknown) => {
      const bug = new ActionError("INTERNAL", "This server built a result outside its contract.", {
        // The same call builds it the same way, and a prepare holds a quote each time.
        retryable: false,
        details: { reason: "output_contract" },
      });
      return failed(bug, args, thrown ?? bug);
    };
    if (!ACTION_OUTPUT.safeParse(output).success) return broken();
    try {
      return toResult(output);
    } catch (error) {
      return broken(error);
    }
  };
  const served = servedInputs.get(server) ?? new Map<string, z.ZodObject<z.ZodRawShape>>();
  served.set(name, z.object(input as z.ZodRawShape));
  servedInputs.set(server, served);
  // ToolCallback<Args> is a conditional type TypeScript can't narrow while Args is generic;
  // for a zod shape it is exactly (args: ShapeOutput<Args>, extra) => CallToolResult.
  registerAppTool(
    server,
    moduleOf(module),
    name,
    description,
    input,
    annotations,
    handler as unknown as ToolCallback<Args>,
    ACTION_OUTPUT,
  );
}

/**
 * The output as structured content and as text: the instruction first, where a model reading only `content` meets it
 * before anything else, then the same result as compact JSON.
 */
function toResult(output: ActionOutput, isError = false): CallToolResult {
  const { requestId } = getRequestContext();
  const out = requestId ? { ...output, requestId } : output;
  return {
    content: [{ type: "text", text: resultText(out) }],
    structuredContent: out,
    ...(isError && { isError }),
  };
}

/** A result as text: the instruction first, for a client that reads only that, then the whole result as JSON. */
export const resultText = (output: { nextStep: string }) => `Next: ${output.nextStep}\n\n${JSON.stringify(output)}`;
