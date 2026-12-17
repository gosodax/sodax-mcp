/**
 * The contract every swap, bridge, leverage and money market tool decision keeps, as violations for tests to assert empty. Each call an action
 * names is checked against that tool's real input schema, with only the values the action says to add filled in: an
 * agent that follows the action as written makes a call the server accepts.
 */

import { ACTION_TOOL_NAMES, type ActionToolName, type Call, type Decision, type NextAction } from "../nextAction.js";
import { nextActionSchema } from "../nextActionSchema.js";
import { toolSchemas } from "./toolInputs.js";

/** A tool's structured content: its result with the decision it carries. */
export type ToolResult = Record<string, unknown> & {
  status?: string;
  nextAction?: NextAction;
  terminal?: boolean;
  outcome?: string;
};

const TX = `0x${"a".repeat(64)}`;
const ID = "6f1c2d3e-4b5a-4c6d-8e7f-901234567890";
const WALLET = `0x${"1".repeat(40)}`;

/** Arguments each tool accepts, as a caller would send them: what a failure's decision is built from. */
export const TOOL_ARGS: Record<ActionToolName, Record<string, unknown>> = {
  sodax_resolve_token: { chain: "arbitrum", query: "USDC", for: "swap" },
  sodax_get_balance: { chain: "arbitrum", address: WALLET, token: "USDC", for: "swap" },
  sodax_swap_price: { fromChain: "arbitrum", fromToken: "USDC", toChain: "sonic", toToken: "S", amount: "5" },
  sodax_swap_prepare: {
    fromChain: "arbitrum",
    fromToken: "USDC",
    toChain: "sonic",
    toToken: "S",
    amount: "5",
    fromAddress: WALLET,
    slippageBps: 100,
    deadlineMinutes: 15,
  },
  sodax_swap_submit_and_track: { txHash: TX, quoteId: ID },
  sodax_swap_cancel: { txHash: TX, quoteId: ID },
  sodax_bridge_tokens: { fromChain: "arbitrum", toChain: "base" },
  sodax_bridge_preview: { fromChain: "arbitrum", fromToken: "USDC", toChain: "base", toToken: "USDC", amount: "5" },
  sodax_bridge_prepare: {
    fromChain: "arbitrum",
    fromToken: "USDC",
    toChain: "base",
    toToken: "USDC",
    amount: "5",
    fromAddress: WALLET,
  },
  sodax_bridge_submit_and_track: { txHash: TX, bridgeId: ID },
  sodax_leverage_vaults: {},
  sodax_leverage_position: { address: WALLET },
  sodax_leverage_quote: {
    action: "withdraw",
    vault: "lsodaWEETH",
    fromChain: "arbitrum",
    amount: "1",
    unit: "shares",
    toChain: "base",
    toToken: "USDC",
  },
  sodax_leverage_deposit_prepare: {
    vault: "lsodaWEETH",
    fromChain: "arbitrum",
    fromToken: "USDC",
    amount: "5",
    fromAddress: WALLET,
    slippageBps: 100,
    deadlineMinutes: 15,
  },
  sodax_leverage_withdraw_prepare: {
    vault: "lsodaWEETH",
    fromChain: "arbitrum",
    fromAddress: WALLET,
    amount: "1",
    toChain: "base",
    toToken: "USDC",
    slippageBps: 100,
    deadlineMinutes: 15,
  },
  sodax_leverage_submit_and_track: { txHash: TX, quoteId: ID },
  sodax_leverage_cancel: { txHash: TX, quoteId: ID },
  sodax_mm_markets: { chain: "arbitrum", token: "USDC" },
  sodax_mm_position: { chain: "arbitrum", address: WALLET },
  sodax_mm_supply_prepare: { chain: "arbitrum", token: "USDC", amount: "5", address: WALLET },
  sodax_mm_withdraw_prepare: { chain: "arbitrum", token: "USDC", amount: "5", address: WALLET, toChain: "base" },
  sodax_mm_borrow_prepare: { chain: "arbitrum", token: "USDC", amount: "5", address: WALLET },
  sodax_mm_repay_prepare: { chain: "arbitrum", token: "USDC", amount: "max", address: WALLET },
  sodax_mm_submit_and_track: { txHash: TX, actionId: ID },
};

/** The tools that are called once the user's wallet sent something. */
export const AFTER_SEND_TOOLS: readonly ActionToolName[] = [
  "sodax_swap_submit_and_track",
  "sodax_swap_cancel",
  "sodax_bridge_submit_and_track",
  "sodax_leverage_submit_and_track",
  "sodax_leverage_cancel",
  "sodax_mm_submit_and_track",
];

/** The action tools a full connection serves: every one the contract names. */
export const SERVED_TOOLS: readonly ActionToolName[] = ACTION_TOOL_NAMES;

// What a user or a wallet would plausibly give for a field an action leaves open.
const PLACEHOLDERS: Record<string, unknown> = {
  txHash: TX,
  cancelTxHash: `0x${"c".repeat(64)}`,
  quoteId: ID,
  bridgeId: ID,
  actionId: ID,
  amount: "1",
  unit: "shares",
  fromAddress: WALLET,
  toAddress: WALLET,
  address: WALLET,
  chain: "sonic",
  fromChain: "sonic",
  toChain: "base",
  query: "USDC",
  token: "USDC",
  fromToken: "USDC",
  toToken: "USDC",
};

const toolInputs = toolSchemas;

/** Every way `tool` would refuse `args` once the fields in `fill` are added. */
export function callBreaks({ tool, args }: Call, fill: readonly string[] = []): string[] {
  if (!ACTION_TOOL_NAMES.includes(tool)) return [`${tool} is not an action tool`];
  const schema = toolInputs()[tool];
  if (!schema) return [`${tool} is not registered`];
  const breaks = fill.flatMap(field => [
    ...(field in schema.shape ? [] : [`${tool} takes no ${field}`]),
    ...(field in args ? [`${tool}'s args already hold ${field}, which is to be filled in`] : []),
  ]);
  const filled = { ...args, ...Object.fromEntries(fill.map(field => [field, PLACEHOLDERS[field] ?? "x"])) };
  for (const issue of schema.safeParse(filled).error?.issues ?? []) {
    breaks.push(`${tool} args: ${issue.path.join(".")} ${issue.message}`);
  }
  return breaks;
}

/** Every call an action names, each with the fields its caller fills in. */
export function callsOf(action: NextAction): { call: Call; fill: string[] }[] {
  switch (action.type) {
    case "call_tool":
      return [{ call: action, fill: [] }];
    case "ask_user": {
      // Optional fields keep the call's own value when the user gives none.
      const fill = (action.answer?.fields ?? []).filter(field => !field.optional).map(field => field.name);
      return [
        ...(action.options ?? []).map(option => ({ call: option.call, fill: [] })),
        ...(action.answer ? [{ call: action.answer.call, fill }] : []),
        ...(action.retry ? [{ call: action.retry, fill: [] }] : []),
      ];
    }
    case "wallet_send":
      return [{ call: action.afterSend, fill: [action.afterSend.needs] }];
    case "done":
      return [];
  }
}

// Every key an action may carry, by type: anything else (another action, a count, a pointer to earlier arguments)
// is outside the contract.
const ACTION_KEYS: Record<NextAction["type"], string[]> = {
  call_tool: ["type", "tool", "args", "afterSec"],
  ask_user: ["type", "question", "options", "answer", "retry"],
  wallet_send: ["type", "chain", "stepsAt", "batchAt", "confirm", "expiresAt", "afterSend"],
  done: ["type"],
};

const extraKeys = (value: object, allowed: string[]) => Object.keys(value).filter(key => !allowed.includes(key));

/** The keys `action` carries beyond its type's own, its calls' included. */
function strayKeys(action: NextAction): string[] {
  const stray = extraKeys(action, ACTION_KEYS[action.type]);
  if (action.type === "ask_user") {
    for (const option of action.options ?? []) stray.push(...extraKeys(option, ["label", "call"]));
    if (action.answer) stray.push(...extraKeys(action.answer, ["fields", "call"]));
  }
  for (const { call } of callsOf(action)) {
    if (call !== action) stray.push(...extraKeys(call, ["tool", "args", "needs"]));
  }
  return stray;
}

/** A sentence may forbid sending again; it may never ask for it. */
export const asksToResend = (text: string) =>
  /\b(send|resend|sign)\b[^.]*\bagain\b/i.test(
    text.replace(/\b(must not|mustn't|not to|never|don't|do not)\b[^.]*/gi, ""),
  );

/**
 * Every way `decision` breaks the contract; empty when it keeps it. `from` is the tool that returned it: after a
 * send, no sentence may ask for another. `sends` is true for the two results a wallet acts on.
 */
export function contractBreaks(
  decision: Decision,
  { from, sends = false }: { from?: ActionToolName; sends?: boolean } = {},
) {
  const breaks: string[] = [];
  const { nextAction, terminal, outcome, nextStep } = decision;
  if (terminal !== (nextAction.type === "done")) breaks.push(`terminal is ${terminal} with a ${nextAction.type}`);
  if (outcome && nextAction.type !== "done") breaks.push(`an outcome on a ${nextAction.type}`);
  if (!nextStep) breaks.push("no nextStep");
  for (const issue of nextActionSchema.safeParse(nextAction).error?.issues ?? []) {
    breaks.push(`schema: ${issue.path.join(".")} ${issue.message}`);
  }
  for (const key of strayKeys(nextAction)) breaks.push(`an action carries ${key}, which the contract doesn't have`);
  if (nextAction.type === "wallet_send" && !sends) breaks.push("a wallet_send outside a prepare or a cancel's ready");
  if (nextAction.type === "ask_user") {
    if (!nextAction.question) breaks.push("an ask_user with no question");
    if (nextAction.options?.length === 0) breaks.push("an ask_user with an empty options list");
    if (nextAction.answer?.fields.length === 0) breaks.push("an ask_user answer with no fields");
  }
  for (const { call, fill } of callsOf(nextAction)) breaks.push(...callBreaks(call, fill));
  if (from && AFTER_SEND_TOOLS.includes(from) && asksToResend(nextStep)) breaks.push("asks to send again after a send");
  // A tool the sentence says to call, in the clause that says "call", is one the action calls. A done calls nothing:
  // its sentence may point at a read, or at the agent's own call a resolved token goes back to.
  if (nextAction.type !== "done") {
    const called: string[] = callsOf(nextAction).map(({ call }) => call.tool);
    for (const [, tool] of nextStep.matchAll(/\b[Cc]all\b[^.;:]*?\b(sodax_[a-z_]+)/g)) {
      if (!called.includes(tool)) breaks.push(`the sentence says to call ${tool}, which the action doesn't`);
    }
  }
  if (nextAction.type === "done" && /\bask the user\b/i.test(nextStep)) breaks.push("a done that asks the user");
  return breaks;
}

/** The argument each tool's throw sites most often name as the one to ask for again. */
export const TOOL_FIELD: Record<ActionToolName, string> = {
  sodax_resolve_token: "query",
  sodax_get_balance: "token",
  sodax_swap_price: "amount",
  sodax_swap_prepare: "amount",
  sodax_swap_submit_and_track: "txHash",
  sodax_swap_cancel: "txHash",
  sodax_bridge_tokens: "toChain",
  sodax_bridge_preview: "amount",
  sodax_bridge_prepare: "amount",
  sodax_bridge_submit_and_track: "txHash",
  sodax_leverage_vaults: "vault",
  sodax_leverage_position: "address",
  sodax_leverage_quote: "amount",
  sodax_leverage_deposit_prepare: "amount",
  sodax_leverage_withdraw_prepare: "amount",
  sodax_leverage_submit_and_track: "txHash",
  sodax_leverage_cancel: "txHash",
  sodax_mm_markets: "token",
  sodax_mm_position: "address",
  sodax_mm_supply_prepare: "amount",
  sodax_mm_withdraw_prepare: "amount",
  sodax_mm_borrow_prepare: "amount",
  sodax_mm_repay_prepare: "amount",
  sodax_mm_submit_and_track: "txHash",
};
