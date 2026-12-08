/**
 * The decisions a swap and a vault deposit or withdraw share, as intents: the USD checks a quote carries, the wallet
 * send of a ready quote, and a cancel's. Each product words its own quote and track around them.
 */

import { SODAX_HELP_DESK, SWAP_USD_WARN } from "../../constants.js";
import type { CancelResult } from "../../services/shared/intent/cancel.js";
import type { IntentSummary, ReadyIntent } from "../../services/shared/intent/prepare.js";
import type { NotCancellable } from "../../services/shared/intent/state.js";
import {
  type ActionToolName,
  type ConfirmSummary,
  type Decision,
  type IntentConfirmKind,
  type Outcome,
  callTool,
  done,
  ongoing,
} from "../nextAction.js";
import { SEND_BATCH, SIGN_NON_EVM_TX, approveOf } from "./common.js";
import { DEFAULT_RETRY_AFTER_SEC } from "./errors.js";
import { PRODUCT_TOOLS } from "./products.js";
import { helpDesk, stateDecision } from "./track.js";

// ── Quotes ──────────────────────────────────────────────────────────────

export const usd = (value: number) => `$${value.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

type QuoteWarning = Extract<ConfirmSummary, { kind: "swap" }>["warnings"][number];

type UsdValues = Pick<IntentSummary, "usdValue" | "usdOut">;

/**
 * What the quote's USD values couldn't settle. Warns, never refuses: an agent passing base units as token units
 * shows up as a huge value, and an output with no price skips the off-market check.
 */
function usdChecks({ usdValue, usdOut }: UsdValues): QuoteWarning[] {
  if (usdValue === null) return ["usd_unchecked"];
  return [
    ...(Number(usdValue) > SWAP_USD_WARN ? (["above_warn_level"] as const) : []),
    ...(usdOut === null ? (["rate_unchecked"] as const) : []),
  ];
}

/** `usdChecks` as the sentences a quote's nextStep carries; `what` is the swap's name, a vault's deposit for one. */
export function usdWarning(quote: UsdValues, what = "swap"): string {
  const checks = usdChecks(quote);
  if (checks.includes("usd_unchecked")) {
    return " Its USD value couldn't be checked, so confirm a large amount with the user before anything is signed.";
  }
  const unpriced = checks.includes("rate_unchecked")
    ? " What they receive has no USD price here, so the rate wasn't checked against the market: confirm the amounts with the user before anything is signed."
    : "";
  if (!checks.includes("above_warn_level")) return unpriced;
  return ` This ${what} is worth about ${usd(Number(quote.usdValue))}, above this server's warning level of ${usd(SWAP_USD_WARN)}: confirm the amount with the user before anything is signed.${unpriced}`;
}

/** How the user's wallet sends a ready quote's steps: `what` names a non-EVM wallet's one step. */
export function sendStep({ from, steps, batch }: Pick<ReadyIntent, "from" | "steps" | "batch">, what: string): string {
  const [first] = steps;
  return "chainType" in first
    ? `Once they confirm, have their ${from.chain.name} wallet send the ${what} step before it expires: ${SIGN_NON_EVM_TX[first.chainType]}.`
    : `Once they confirm, have their wallet on ${from.chain.name} (chain id ${first.chainId}) send the steps in order before it expires, each mined before the next${batch ? SEND_BATCH : ""}.`;
}

/**
 * A ready quote's wallet send: the summary the user confirms (its `kind` saying which product), the steps, and the
 * track to call once the last one is broadcast.
 */
export function sendDecision(
  nextStep: string,
  quote: ReadyIntent,
  {
    kind,
    track,
    ownAddress,
  }: {
    kind: IntentConfirmKind;
    track: ActionToolName;
    /** The recipient is the sender's own address on another chain. */
    ownAddress: boolean;
  },
): Decision {
  const { from, to, partnerFee } = quote;
  const allowance = approveOf(quote);
  const confirm: ConfirmSummary = {
    ...kind,
    quoteId: quote.quoteId,
    expiresAt: quote.expiresAt,
    send: { amount: from.amount, symbol: from.symbol, chain: from.chain.key },
    receiveAtLeast: { amount: to.minimumAmount, symbol: to.symbol, chain: to.chain.key },
    expected: { amount: to.expectedAmount, symbol: to.symbol },
    recipient: quote.toAddress,
    ...(partnerFee && { partnerFee: { amount: partnerFee.amount, symbol: partnerFee.symbol } }),
    usdValue: quote.usdValue,
    usdOut: quote.usdOut,
    ...(allowance && { approve: { spender: allowance.spender, amount: allowance.amount, symbol: allowance.symbol } }),
    warnings: [...usdChecks(quote), ...(ownAddress ? (["own_address_other_chain"] as const) : [])],
  };
  return ongoing(nextStep, {
    type: "wallet_send",
    chain: from.chain.key,
    stepsAt: "steps",
    ...(quote.batch && { batchAt: "batch" as const }),
    confirm,
    expiresAt: quote.expiresAt,
    afterSend: { tool: track, args: { quoteId: quote.quoteId }, needs: "txHash" },
  });
}

// ── Cancelling ──────────────────────────────────────────────────────────

const NOT_CANCELLABLE: Record<
  Exclude<NotCancellable, "not_submitted" | "not_on_hub_yet" | "not_served">,
  [(what: string, returnsTo: string) => string, Outcome]
> = {
  solved: [what => `The ${what} is already filled, so there's nothing to cancel.`, "succeeded"],
  cancelled: [
    (what, returnsTo) => `The ${what} is already cancelled: its funds are returned to ${returnsTo}.`,
    "cancelled",
  ],
  refunding: [
    (what, returnsTo) => `The ${what} is already being refunded to ${returnsTo}, so no cancel is needed.`,
    "refunding",
  ],
  too_late: [
    what =>
      `This server no longer follows this ${what}, so it can't take a cancel for it. Its funds aren't lost: tell the user to give the ${what}'s transaction hash and this result's requestId to ${SODAX_HELP_DESK}.`,
    "held",
  ],
};

/** What a cancel's decision names: the product, whose tools follow and cancel it, and what the user calls it. */
export interface CancelWords {
  product: "swap" | "leverage";
  what: string;
  /** Where its funds go back, when not the user's source address: a withdrawal's shares, say. */
  returnsTo?: string;
  /** What reads whether they came back, when not the balance of that address. */
  readBack?: string;
}

/** A cancel's decision, for a swap or a vault's deposit or withdrawal: the same states, the same calls. */
export function cancelDecisionFor(words: CancelWords, result: CancelResult): Decision {
  const { what } = words;
  const returnsTo = words.returnsTo ?? "the user's source address";
  const readBack = words.readBack ?? "sodax_get_balance on the user's source address";
  const { track, cancel } = PRODUCT_TOOLS[words.product];
  const { txHash, quoteId } = result;
  const args = { txHash, quoteId };
  const noResend = `The user must not send the ${what} again.`;
  switch (result.status) {
    case "not_found":
      // A cancel the wallet already sent goes with the corrected id: without it another would be built.
      return stateDecision(
        {
          product: words.product,
          what,
          tool: cancel,
          id: quoteId,
          ...(words.returnsTo && { returnsTo }),
          ...(result.cancelTxHash && { keep: { cancelTxHash: result.cancelTxHash } }),
        },
        { ...result, status: "not_found" },
      );
    case "not_cancellable":
      if (result.reason === "not_submitted") {
        return ongoing(
          `The swap service doesn't have this ${what} yet, so there's nothing to cancel there: call ${track} with the same txHash and quoteId first, which submits it, and follow its answer. ${noResend}`,
          callTool(track, args),
        );
      }
      if (result.reason === "not_served") {
        return ongoing(
          `This server doesn't take a cancel for this ${what} yet. Left unfilled, it is refunded to ${returnsTo} after its deadline on its own: call ${track} with the same txHash and quoteId and follow its answer. ${noResend}`,
          callTool(track, args),
        );
      }
      if (result.reason === "not_on_hub_yet") {
        return ongoing(
          `The ${what} hasn't reached the SODAX hub yet, where a cancel acts: call ${cancel} again in about ${DEFAULT_RETRY_AFTER_SEC} seconds with the same arguments. ${noResend}`,
          callTool(cancel, args, DEFAULT_RETRY_AFTER_SEC),
        );
      }
      return done(
        `${NOT_CANCELLABLE[result.reason][0](what, returnsTo)} ${noResend}`,
        NOT_CANCELLABLE[result.reason][1],
      );
    case "ready": {
      const [step] = result.steps;
      const send =
        "chainType" in step
          ? `have their ${result.chain?.name ?? "source chain"} wallet send the cancel step: ${SIGN_NON_EVM_TX[step.chainType]}`
          : `have their wallet, on chain id ${step.chainId}, send the cancel step`;
      return ongoing(
        `Once the user confirms they want to cancel, ${send}. Right after it is broadcast, call ${cancel} again with the same arguments plus its hash as cancelTxHash. Cancelling costs gas, and one cancel is taken per ${what}: don't build another.`,
        {
          type: "wallet_send",
          chain: result.chain?.key ?? "",
          stepsAt: "steps",
          confirm: { kind: "cancel", chain: result.chain?.key ?? "", txHash },
          afterSend: { tool: cancel, args, needs: "cancelTxHash" },
        },
      );
    }
    case "cancelling":
      return ongoing(
        `The cancel is sent and on its way to the SODAX hub: call ${cancel} again in about ${result.retryAfterSec} seconds with the same arguments. The user must not send another cancel or the ${what} again.`,
        callTool(cancel, { ...args, cancelTxHash: result.cancelTxHash }, result.retryAfterSec),
      );
    case "cancelled":
      return done(`The ${what} is cancelled: its funds are returned to ${returnsTo}. ${noResend}`, "cancelled");
    case "cancel_unconfirmed":
      return done(
        `The cancel (${result.cancelTxHash}) was sent, but the swap service doesn't show the ${what} cancelled. ${readBack} shows whether the funds came back; if they haven't, tell the user to ${helpDesk(txHash)}. They must not send another cancel or the ${what} again.`,
        "unknown",
      );
  }
}
