/**
 * Each swap tool result's decision: its `nextAction`, whether it's `terminal`, its `outcome`, and the `nextStep`
 * sentence, from one function per kind of result so the action and the sentence can't disagree.
 *
 * Every call an action names carries its arguments in full: a result's own canonical values (chain keys, token
 * addresses, amounts, ids), or for a failure the arguments the failed call took, as its schema read them. Sentences
 * and questions are built from enums, catalog names, checked hashes and the quote's record only.
 */

import { SODAX_HELP_DESK, SWAP_USD_WARN } from "../../constants.js";
import { addressAsk } from "../../services/shared/sides.js";
import { isHubChain } from "../../services/sodax.js";
import type { CancelResult } from "../../services/swap/cancel.js";
import type { SwapQuote } from "../../services/swap/quote.js";
import type { NotCancellable } from "../../services/swap/status.js";
import type { TrackResult } from "../../services/swap/track.js";
import {
  type ConfirmSummary,
  type Decision,
  type Outcome,
  askAnswer,
  askOptions,
  callTool,
  done,
  ongoing,
} from "../nextAction.js";
import {
  SEND_BATCH,
  SIGN_NON_EVM_TX,
  approveOf,
  approveText,
  pairArgsOf,
  readyQuestion,
  sendsToOwnAddressElsewhere,
  walletFirst,
} from "./common.js";
import { DEFAULT_RETRY_AFTER_SEC } from "./errors.js";
import { helpDesk, stateDecision } from "./track.js";

const TRACK = "sodax_swap_submit_and_track";
const CANCEL = "sodax_swap_cancel";
const PREPARE = "sodax_swap_prepare";

// ── Quotes ──────────────────────────────────────────────────────────────

const usd = (value: number) => `$${value.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

type QuoteWarning = Extract<ConfirmSummary, { kind: "swap" }>["warnings"][number];

/**
 * What the quote's USD values couldn't settle. Warns, never refuses: an agent passing base units as token units
 * shows up as a huge value, and an output with no price skips the off-market check.
 */
function usdChecks({ usdValue, usdOut }: SwapQuote): QuoteWarning[] {
  if (usdValue === null) return ["usd_unchecked"];
  return [
    ...(Number(usdValue) > SWAP_USD_WARN ? (["above_warn_level"] as const) : []),
    ...(usdOut === null ? (["rate_unchecked"] as const) : []),
  ];
}

/** `usdChecks` as the sentences a quote's nextStep carries. */
function usdWarning(quote: SwapQuote): string {
  const checks = usdChecks(quote);
  if (checks.includes("usd_unchecked")) {
    return " Its USD value couldn't be checked, so confirm a large amount with the user before anything is signed.";
  }
  const unpriced = checks.includes("rate_unchecked")
    ? " What they receive has no USD price here, so the rate wasn't checked against the market: confirm the amounts with the user before anything is signed."
    : "";
  if (!checks.includes("above_warn_level")) return unpriced;
  return ` This swap is worth about ${usd(Number(quote.usdValue))}, above this server's warning level of ${usd(SWAP_USD_WARN)}: confirm the amount with the user before anything is signed.${unpriced}`;
}

function quoteNextStep(quote: SwapQuote): string {
  const { from, to, partnerFee } = quote;
  const fee = partnerFee ? `, including a ${partnerFee.amount} ${partnerFee.symbol} partner fee,` : "";
  const sendAndReceive = `${from.amount} ${from.symbol} on ${from.chain.name}${fee} and receive about ${to.expectedAmount} ${to.symbol} on ${to.chain.name}`;
  const warning = usdWarning(quote);
  if (quote.status === "price") {
    const needed = quote.prepareNeeds.map(field => addressAsk(field, from.chain.name, to.chain.name));
    return `Show the user they would send ${sendAndReceive}.${warning} Once the user is ready to sign, call sodax_swap_prepare with the same arguments plus ${needed.join(" and ")}. ${walletFirst(from.chain.name)}`;
  }
  const show = `Show the user they send ${sendAndReceive} (at least ${quote.to.minimumAmount})`;
  const sameAddress = sendsToOwnAddressElsewhere(quote)
    ? ` (the sender's own address: make sure they control it on ${to.chain.name})`
    : "";
  const batch = quote.batch ? SEND_BATCH : "";
  const [first] = quote.steps;
  const allowance = approveOf(quote);
  const approve = allowance ? approveText(allowance) : "";
  const send =
    "chainType" in first
      ? `Once they confirm, have their ${from.chain.name} wallet send the swap step before it expires: ${SIGN_NON_EVM_TX[first.chainType]}.`
      : `Once they confirm, have their wallet on ${from.chain.name} (chain id ${first.chainId}) send the steps in order before it expires, each mined before the next${batch}.`;
  // The rest is in the result itself: `nextAction.confirm` (what to show), `steps` and `batch` (what to send).
  return [
    `${show} at ${quote.toAddress}${sameAddress}; the quote expires at ${quote.expiresAt}.${warning}${"chainType" in first ? "" : approve}`,
    "Balances aren't checked here; sodax_get_balance reads them.",
    send,
    `Right after the swap is broadcast, call sodax_swap_submit_and_track with the quoteId and its hash, even past the expiry: it submits the swap${isHubChain(from.chain.key) ? "" : ", or starts its refund"}.`,
  ].join(" ");
}

/**
 * A price asks for what preparing needs; a ready quote is shown to the user, signed in order, and tracked from the
 * moment its last step is broadcast.
 */
export function quoteDecision(quote: SwapQuote): Decision {
  const nextStep = quoteNextStep(quote);
  if (quote.status === "price") {
    return ongoing(
      nextStep,
      askAnswer(readyQuestion(quote.prepareNeeds, quote.from.chain.name, quote.to.chain.name), quote.prepareNeeds, {
        tool: PREPARE,
        args: pairArgsOf(quote),
      }),
    );
  }
  const { from, to, partnerFee } = quote;
  const allowance = approveOf(quote);
  const summary: ConfirmSummary = {
    kind: "swap",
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
    warnings: [
      ...usdChecks(quote),
      ...(sendsToOwnAddressElsewhere(quote) ? (["own_address_other_chain"] as const) : []),
    ],
  };
  return ongoing(nextStep, {
    type: "wallet_send",
    chain: from.chain.key,
    stepsAt: "steps",
    ...(quote.batch && { batchAt: "batch" as const }),
    confirm: summary,
    expiresAt: quote.expiresAt,
    afterSend: { tool: TRACK, args: { quoteId: quote.quoteId }, needs: "txHash" },
  });
}

// ── Tracking ────────────────────────────────────────────────────────────

const swapWords = (quoteId: string) => ({ what: "swap", tool: TRACK, id: quoteId }) as const;

export const trackDecision = (result: TrackResult): Decision => stateDecision(swapWords(result.quoteId), result);

// ── Cancelling ──────────────────────────────────────────────────────────

const NOT_CANCELLABLE: Record<Exclude<NotCancellable, "not_submitted" | "not_on_hub_yet">, [string, Outcome]> = {
  solved: ["The swap is already filled, so there's nothing to cancel.", "succeeded"],
  cancelled: ["The swap is already cancelled: its funds are returned to the user's source address.", "cancelled"],
  refunding: ["The swap is already being refunded to the user's source address, so no cancel is needed.", "refunding"],
  too_late: [
    `This server no longer follows this swap, so it can't take a cancel for it. Its funds aren't lost: tell the user to give the swap's transaction hash and this result's requestId to ${SODAX_HELP_DESK}.`,
    "held",
  ],
};

export function cancelDecision(result: CancelResult): Decision {
  const { txHash, quoteId } = result;
  const args = { txHash, quoteId };
  const noResend = "The user must not send the swap again.";
  switch (result.status) {
    case "not_found":
      // A cancel the wallet already sent goes with the corrected id: without it another would be built.
      return stateDecision(
        {
          ...swapWords(quoteId),
          tool: CANCEL,
          ...(result.cancelTxHash && { keep: { cancelTxHash: result.cancelTxHash } }),
        },
        { ...result, status: "not_found" },
      );
    case "not_cancellable":
      if (result.reason === "not_submitted") {
        return ongoing(
          `The swap service doesn't have this swap yet, so there's nothing to cancel there: call ${TRACK} with the same txHash and quoteId first, which submits it, and follow its answer. ${noResend}`,
          callTool(TRACK, args),
        );
      }
      if (result.reason === "not_on_hub_yet") {
        return ongoing(
          `The swap hasn't reached the SODAX hub yet, where a cancel acts: call ${CANCEL} again in about ${DEFAULT_RETRY_AFTER_SEC} seconds with the same arguments. ${noResend}`,
          callTool(CANCEL, args, DEFAULT_RETRY_AFTER_SEC),
        );
      }
      return done(`${NOT_CANCELLABLE[result.reason][0]} ${noResend}`, NOT_CANCELLABLE[result.reason][1]);
    case "ready": {
      const [step] = result.steps;
      const send =
        "chainType" in step
          ? `have their ${result.chain?.name ?? "source chain"} wallet send the cancel step: ${SIGN_NON_EVM_TX[step.chainType]}`
          : `have their wallet, on chain id ${step.chainId}, send the cancel step`;
      return ongoing(
        `Once the user confirms they want to cancel, ${send}. Right after it is broadcast, call ${CANCEL} again with the same arguments plus its hash as cancelTxHash. Cancelling costs gas, and one cancel is taken per swap: don't build another.`,
        {
          type: "wallet_send",
          chain: result.chain?.key ?? "",
          stepsAt: "steps",
          confirm: { kind: "cancel", chain: result.chain?.key ?? "", txHash },
          afterSend: { tool: CANCEL, args, needs: "cancelTxHash" },
        },
      );
    }
    case "cancelling":
      return ongoing(
        `The cancel is sent and on its way to the SODAX hub: call ${CANCEL} again in about ${result.retryAfterSec} seconds with the same arguments. The user must not send another cancel or the swap again.`,
        callTool(CANCEL, { ...args, cancelTxHash: result.cancelTxHash }, result.retryAfterSec),
      );
    case "cancelled":
      return done(
        `The swap is cancelled: its funds are returned to the user's source address. ${noResend}`,
        "cancelled",
      );
    case "cancel_unconfirmed":
      return done(
        `The cancel (${result.cancelTxHash}) was sent, but the swap service doesn't show the swap cancelled. sodax_get_balance on the user's source address shows whether the funds came back; if they haven't, tell the user to ${helpDesk(txHash)}. They must not send another cancel or the swap again.`,
        "unknown",
      );
  }
}
