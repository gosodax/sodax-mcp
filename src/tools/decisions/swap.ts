/**
 * Each swap tool result's decision: its `nextAction`, whether it's `terminal`, its `outcome`, and the `nextStep`
 * sentence, from one function per kind of result so the action and the sentence can't disagree.
 *
 * Every call an action names carries its arguments in full: a result's own canonical values (chain keys, token
 * addresses, amounts, ids), or for a failure the arguments the failed call took, as its schema read them. Sentences
 * and questions are built from enums, catalog names, checked hashes and the quote's record only.
 */

import type { CancelResult } from "../../services/shared/intent/cancel.js";
import type { TrackResult } from "../../services/shared/intent/track.js";
import { addressAsk } from "../../services/shared/sides.js";
import { isHubChain } from "../../services/sodax.js";
import type { SwapQuote } from "../../services/swap/quote.js";
import { type Decision, askAnswer, ongoing } from "../nextAction.js";
import {
  approveOf,
  approveText,
  pairArgsOf,
  readyQuestion,
  sendsToOwnAddressElsewhere,
  walletFirst,
} from "./common.js";
import { cancelDecisionFor, sendDecision, sendStep, usdWarning } from "./intent.js";
import { PRODUCT_TOOLS } from "./products.js";
import { stateDecision } from "./track.js";

const TRACK = PRODUCT_TOOLS.swap.track;
const [PREPARE] = PRODUCT_TOOLS.swap.prepare;

// ── Quotes ──────────────────────────────────────────────────────────────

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
  const [first] = quote.steps;
  const allowance = approveOf(quote);
  const approve = allowance ? approveText(allowance) : "";
  // The rest is in the result itself: `nextAction.confirm` (what to show), `steps` and `batch` (what to send).
  return [
    `${show} at ${quote.toAddress}${sameAddress}; the quote expires at ${quote.expiresAt}.${warning}${"chainType" in first ? "" : approve}`,
    "Balances aren't checked here; sodax_get_balance reads them.",
    sendStep(quote, "swap"),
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
  return sendDecision(nextStep, quote, {
    kind: { kind: "swap" },
    track: TRACK,
    ownAddress: sendsToOwnAddressElsewhere(quote),
  });
}

// ── Tracking ────────────────────────────────────────────────────────────

const swapWords = (quoteId: string) => ({ product: "swap", tool: TRACK, id: quoteId }) as const;

export const trackDecision = (result: TrackResult): Decision => stateDecision(swapWords(result.quoteId), result);

// ── Cancelling ──────────────────────────────────────────────────────────

export const cancelDecision = (result: CancelResult): Decision =>
  cancelDecisionFor({ product: "swap", what: "swap" }, result);
