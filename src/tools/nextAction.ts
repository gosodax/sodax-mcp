/**
 * The machine-readable half of every swap and bridge tool result: `nextAction` says what happens next and who does it,
 * `terminal` whether any tool call can still move the result on, and `outcome` where a sent swap ended up. An action
 * is flat: it never holds another action, counts nothing and carries each call's arguments in full, so an agent with
 * no runtime of its own can follow it. Every wait is bounded by this server's own clock (a tracked swap past its
 * time answers `needs_support`, a record expires). Each result's `nextStep` comes from the same decision, so the two
 * can't disagree.
 */

import type { BridgeWarning, PartnerFeeAmount } from "../services/bridge/prepare.js";
import type { HealthFactors, MmAction } from "../services/moneyMarket/types.js";
import type { IntentOperation } from "../services/shared/intent/records.js";

export const ACTION_TOOL_NAMES = [
  "sodax_resolve_token",
  "sodax_get_balance",
  "sodax_swap_price",
  "sodax_swap_prepare",
  "sodax_swap_submit_and_track",
  "sodax_swap_cancel",
  "sodax_bridge_tokens",
  "sodax_bridge_preview",
  "sodax_bridge_prepare",
  "sodax_bridge_submit_and_track",
  "sodax_leverage_vaults",
  "sodax_leverage_position",
  "sodax_leverage_quote",
  "sodax_leverage_deposit_prepare",
  "sodax_leverage_withdraw_prepare",
  "sodax_leverage_submit_and_track",
  "sodax_leverage_cancel",
  "sodax_mm_markets",
  "sodax_mm_position",
  "sodax_mm_supply_prepare",
  "sodax_mm_withdraw_prepare",
  "sodax_mm_borrow_prepare",
  "sodax_mm_repay_prepare",
  "sodax_mm_submit_and_track",
] as const;
export type ActionToolName = (typeof ACTION_TOOL_NAMES)[number];

/**
 * Where a sent swap's funds ended up, once nothing more can change it. `sent`: the relay sent a bridge on to a chain
 * this server can't follow to its end, whose explorer shows the arrival. `failed`: a money market borrow or withdraw
 * the pool didn't carry out, which moved nothing.
 */
export const OUTCOMES = ["succeeded", "sent", "cancelled", "refunding", "failed", "held", "unknown"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** What a swap's confirm summary warns of. */
export const QUOTE_WARNINGS = [
  "usd_unchecked",
  "above_warn_level",
  "rate_unchecked",
  "own_address_other_chain",
] as const;

/**
 * What a money market action's confirm summary warns of. `max_as_read`: the amount is the debt or the supply read at
 * prepare, which interest moves on.
 */
export const MONEY_MARKET_WARNINGS = ["low_health_factor", "own_address_other_chain", "max_as_read"] as const;

interface Amount {
  amount: string;
  symbol: string;
  chain: string;
}

/** What the user agrees to before a swap's or a vault deposit's or withdraw's steps are sent. */
interface SwapConfirm {
  quoteId: string;
  expiresAt: string;
  send: Amount;
  receiveAtLeast: Amount;
  expected: { amount: string; symbol: string };
  recipient: string;
  partnerFee?: { amount: string; symbol: string };
  usdValue: string | null;
  usdOut: string | null;
  approve?: { spender: string; amount: string; symbol: string };
  warnings: (typeof QUOTE_WARNINGS)[number][];
}

/** Which intent a `SwapConfirm` is for. A deposit's recipient is the user's own hub wallet; a withdraw sends no token. */
export type IntentConfirmKind = { kind: "swap" } | { kind: "leverage"; operation: IntentOperation; vault: string };

export type ConfirmSummary =
  | (IntentConfirmKind & SwapConfirm)
  | {
      kind: "bridge";
      bridgeId: string;
      expiresAt: string;
      send: Amount;
      /** What the recipient gets: the amount sent, less the partner fee, in the token received. */
      receive: Amount;
      recipient: string;
      partnerFee: PartnerFeeAmount;
      approve?: { spender: string; amount: string; symbol: string };
      warnings: (BridgeWarning | "own_address_other_chain")[];
    }
  | {
      kind: "moneyMarket";
      action: MmAction;
      actionId: string;
      expiresAt: string;
      /** A supply or a repay: what leaves the wallet. */
      send?: Amount;
      /** A withdraw or a borrow: what the recipient gets. Nothing leaves the wallet. */
      receive?: Amount;
      /** A borrow: the debt taken on, the amount borrowed before any partner fee; `chain` is the position's. */
      debt?: Amount;
      /** A first step that registers the recipient's storage on NEAR: the deposit it pays. */
      storageDeposit?: Amount;
      recipient?: string;
      /** A supply or a repay for another position than the signer's own: whose, and on which chain. */
      position?: { chain: string; address: string };
      /** The position's health factor around the action: `null` where it has no debt. */
      healthFactor?: HealthFactors;
      /** A borrow's, taken from what is paid out. */
      partnerFee?: PartnerFeeAmount;
      approve?: { spender: string; amount: string; symbol: string };
      warnings: (typeof MONEY_MARKET_WARNINGS)[number][];
    }
  | { kind: "cancel"; chain: string; txHash: string }
  | { kind: "amount"; amount: string; symbol: string };

/** A tool call with every argument it needs. */
export interface Call {
  tool: ActionToolName;
  args: Record<string, unknown>;
}

/** A value the user gives: `format` says how it reads; an `optional` one keeps the call's own value when left out. */
export interface AnswerField {
  name: string;
  format?: string;
  optional?: true;
}

export type NextAction =
  /** The agent calls the tool, `afterSec` from now. */
  | ({ type: "call_tool"; afterSec: number } & Call)
  /**
   * The agent asks the user. With `options`, the user picks one and the agent makes that option's call as is.
   * With `answer`, the user gives the named fields and the agent makes `answer.call` with those fields added to its
   * args: the only arguments an agent ever fills in. A question with neither is for the user to act on outside these
   * tools (set up a trustline, check their wallet); `retry`, when present, is the call to make once they have.
   */
  | {
      type: "ask_user";
      question: string;
      options?: { label: string; call: Call }[];
      answer?: { fields: AnswerField[]; call: Call };
      retry?: Call;
    }
  /**
   * The user's wallet sends the result's `steps` in order (or its `batch` in place of the steps that names), each
   * mined successfully before the next, after the user agreed to `confirm`. Once the last is broadcast, the agent
   * calls `afterSend` with that transaction's hash added as `afterSend.needs`.
   */
  | {
      type: "wallet_send";
      chain: string;
      stepsAt: "steps";
      batchAt?: "batch";
      confirm: ConfirmSummary;
      expiresAt?: string;
      afterSend: Call & { needs: "txHash" | "cancelTxHash" };
    }
  /** Nothing more to call: the result's nextStep is what to tell the user, `outcome` where the funds ended up. */
  | { type: "done"; outcome?: Outcome };

export type AskUser = Extract<NextAction, { type: "ask_user" }>;

/** One result's decision: the action, whether it's final, and the sentence that says the same. */
export interface Decision {
  nextStep: string;
  nextAction: NextAction;
  terminal: boolean;
  outcome?: Outcome;
}

/** A result nothing more can move on. */
export const done = (nextStep: string, outcome?: Outcome): Decision => ({
  nextStep,
  nextAction: { type: "done", ...(outcome && { outcome }) },
  terminal: true,
  ...(outcome && { outcome }),
});

/** A result something can still move on. */
export const ongoing = (nextStep: string, nextAction: Exclude<NextAction, { type: "done" }>): Decision => ({
  nextStep,
  nextAction,
  terminal: false,
});

/** A call the agent makes, `afterSec` from now. */
export const callTool = (
  tool: ActionToolName,
  args: Record<string, unknown>,
  afterSec = 0,
): Extract<NextAction, { type: "call_tool" }> => ({ type: "call_tool", tool, args, afterSec });

/** The user picks one option, whose call is made as is. */
export const askOptions = (question: string, options: { label: string; call: Call }[]): AskUser => ({
  type: "ask_user",
  question,
  options,
});

/**
 * The user gives `fields`, which go into `call`: its args carry everything else. A field asked for is left out of
 * the args unless it's optional, so a stale value is never sent in its place.
 */
export const askAnswer = (question: string, fields: (string | AnswerField)[], call: Call): AskUser => {
  const named = fields.map(field => (typeof field === "string" ? { name: field } : field));
  const asked = new Set(named.filter(field => !field.optional).map(field => field.name));
  const args = Object.fromEntries(Object.entries(call.args).filter(([name]) => !asked.has(name)));
  return { type: "ask_user", question, answer: { fields: named, call: { tool: call.tool, args } } };
};

/** The user acts outside these tools; `retry` is the call to make once they have. */
export const askRetry = (question: string, retry: Call): AskUser => ({ type: "ask_user", question, retry });
