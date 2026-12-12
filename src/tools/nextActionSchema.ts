/**
 * `nextAction` in full, typed as the decisions build it: a schema that drifts from `NextAction` fails to compile, and
 * the decision tests check every decision against it. Served as the `sodax://next-action/schema` resource rather than
 * in each tool's output schema, where it would weigh on every `tools/list`. Objects pass other fields through, so a
 * field added later can't fail the SDK's output check, which replaces the whole result. The rules for following it are
 * the `sodax://next-action` resource.
 */

import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { z } from "zod";
import { BRIDGE_WARNINGS } from "../services/bridge/prepare.js";
import { MM_ACTIONS } from "../services/moneyMarket/types.js";
import { INTENT_OPERATIONS } from "../services/shared/intent/records.js";
import {
  ACTION_TOOL_NAMES,
  type ConfirmSummary,
  MONEY_MARKET_WARNINGS,
  type NextAction,
  OUTCOMES,
  QUOTE_WARNINGS,
} from "./nextAction.js";

/** Where the server serves the contract, and this schema. */
export const NEXT_ACTION_URI = "sodax://next-action";
export const NEXT_ACTION_SCHEMA_URI = `${NEXT_ACTION_URI}/schema`;

const amount = z.object({ amount: z.string(), symbol: z.string(), chain: z.string() }).passthrough();
const fee = z.object({ amount: z.string(), symbol: z.string() }).passthrough();
const approve = z.object({ spender: z.string(), amount: z.string(), symbol: z.string() }).passthrough();

// A swap's confirm, which a vault deposit's or withdraw's shares.
const swapConfirm = {
  quoteId: z.string(),
  expiresAt: z.string(),
  send: amount,
  receiveAtLeast: amount,
  expected: fee,
  recipient: z.string(),
  partnerFee: fee.optional(),
  usdValue: z.string().nullable(),
  usdOut: z.string().nullable(),
  approve: approve.optional(),
  warnings: z.array(z.enum(QUOTE_WARNINGS)),
};

const summaryUnion = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("swap"), ...swapConfirm }).passthrough(),
  z
    .object({
      kind: z.literal("leverage"),
      operation: z.enum(INTENT_OPERATIONS),
      vault: z.string().describe("The vault's name."),
      ...swapConfirm,
    })
    .passthrough(),
  z
    .object({
      kind: z.literal("bridge"),
      bridgeId: z.string(),
      expiresAt: z.string(),
      send: amount,
      receive: amount.describe("What the recipient gets: the amount sent, less the partner fee."),
      recipient: z.string(),
      partnerFee: fee.describe("In the token sent: 0 when the connection charges none."),
      approve: approve.optional(),
      warnings: z.array(z.enum([...BRIDGE_WARNINGS, "own_address_other_chain"])),
    })
    .passthrough(),
  z
    .object({
      kind: z.literal("moneyMarket"),
      action: z.enum(MM_ACTIONS),
      actionId: z.string(),
      expiresAt: z.string(),
      send: amount.optional().describe("A supply or a repay: what leaves the wallet."),
      receive: amount
        .optional()
        .describe("A withdraw or a borrow: what the recipient gets; nothing leaves the wallet."),
      debt: amount
        .optional()
        .describe("A borrow: the debt taken on, the amount borrowed before any partner fee; chain is the position's."),
      storageDeposit: amount
        .optional()
        .describe("A first step that registers the recipient's storage on NEAR: the NEAR it pays."),
      recipient: z.string().optional(),
      position: z
        .object({ chain: z.string(), address: z.string() })
        .passthrough()
        .optional()
        .describe(
          "A supply or a repay for another position than the signer's own: only that address can withdraw it, signing on that chain.",
        ),
      healthFactor: z
        .object({ before: z.number().nullable(), after: z.number().nullable() })
        .passthrough()
        .optional()
        .describe("The position's health factor before and after: under 1 it can be liquidated; null with no debt."),
      partnerFee: fee
        .optional()
        .describe(
          "A borrow's, when the connection charges one: in the token paid out, taken from the amount borrowed.",
        ),
      approve: approve.optional(),
      warnings: z.array(z.enum(MONEY_MARKET_WARNINGS)),
    })
    .passthrough(),
  z.object({ kind: z.literal("cancel"), chain: z.string(), txHash: z.string() }).passthrough(),
  z.object({ kind: z.literal("amount"), amount: z.string(), symbol: z.string() }).passthrough(),
]);
const summarySchema: z.ZodType<ConfirmSummary> = summaryUnion;

const call = {
  tool: z.enum(ACTION_TOOL_NAMES),
  args: z.record(z.unknown()).describe("The call's arguments, complete but for what the action says to add."),
};
const callSchema = z.object(call).passthrough();

const actionUnion = z.discriminatedUnion("type", [
  z
    .object({ type: z.literal("call_tool"), ...call, afterSec: z.number().describe("Seconds to wait before calling.") })
    .passthrough()
    .describe("The agent calls the tool with these args, afterSec from now."),
  z
    .object({
      type: z.literal("ask_user"),
      question: z.string().describe("What to ask the user."),
      options: z
        .array(z.object({ label: z.string(), call: callSchema }).passthrough())
        .optional()
        .describe("The user picks one: make that option's call as is."),
      answer: z
        .object({
          fields: z.array(
            z
              .object({ name: z.string(), format: z.string().optional(), optional: z.literal(true).optional() })
              .passthrough(),
          ),
          call: callSchema,
        })
        .passthrough()
        .optional()
        .describe("The user gives these fields: make this call with them added to its args."),
      retry: callSchema
        .optional()
        .describe("With no options or answer, the user acts outside these tools: the call to make once they have."),
    })
    .passthrough()
    .describe("The agent asks the user, then makes the call their answer leads to."),
  z
    .object({
      type: z.literal("wallet_send"),
      chain: z.string(),
      stepsAt: z.literal("steps"),
      batchAt: z.literal("batch").optional(),
      confirm: summarySchema.describe("What the user agrees to before anything is sent."),
      expiresAt: z.string().optional().describe("Never start sending past this ISO time."),
      afterSend: z
        .object({ ...call, needs: z.enum(["txHash", "cancelTxHash"]) })
        .passthrough()
        .describe("Made once the last step is broadcast, with its hash added to args under the name in needs."),
    })
    .passthrough()
    .describe("The user's wallet sends the result's steps (or its batch) in order, each mined before the next."),
  z
    .object({ type: z.literal("done"), outcome: z.enum(OUTCOMES).optional() })
    .passthrough()
    .describe("Nothing more to call: nextStep is what to tell the user."),
]);

export const nextActionSchema: z.ZodType<NextAction> = actionUnion;

// A union missing a whole variant still assigns to the wider type: each kind or type the schema leaves out fails here.
type Uncovered<All extends string, Covered> = Record<Exclude<All, Covered>, never>;
const _everyKind: Uncovered<ConfirmSummary["kind"], z.infer<typeof summaryUnion>["kind"]> = {};
const _everyType: Uncovered<NextAction["type"], z.infer<typeof actionUnion>["type"]> = {};

const ACTION_TYPE_SET: Record<NextAction["type"], true> = {
  call_tool: true,
  ask_user: true,
  wallet_send: true,
  done: true,
};
export const ACTION_TYPES = Object.keys(ACTION_TYPE_SET) as [NextAction["type"], ...NextAction["type"][]];

/** What each tool's output schema states: the action's type, and where its full shape and rules are. */
export const nextActionField = z
  .object({ type: z.enum(ACTION_TYPES) })
  .passthrough()
  .describe(
    `What happens next, and who acts. Each type's fields: the ${NEXT_ACTION_SCHEMA_URI} resource; how to follow it: ${NEXT_ACTION_URI}.`,
  );

/** The full schema as JSON Schema, of a result whose `nextAction` it types. */
export const NEXT_ACTION_JSON_SCHEMA = JSON.stringify(
  toJsonSchemaCompat(z.object({ nextAction: nextActionSchema })),
  null,
  2,
);
