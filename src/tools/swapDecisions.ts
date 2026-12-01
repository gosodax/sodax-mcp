/**
 * Each swap tool result's decision: its `nextAction`, whether it's `terminal`, its `outcome`, and the `nextStep`
 * sentence, from one function per kind of result so the action and the sentence can't disagree.
 *
 * Actions on a result that found the swap carry its arguments in full (`txHash`, `quoteId`); every other action
 * reuses the arguments the runtime sent (`sameArgs`), so nothing here is written back from the caller's own text.
 * Sentences are built from enums, catalog names, checked hashes and the quote's record only.
 */

import { ChainKeys } from "@sodax/types";
import { BRIDGE_HELP, SODAX_HELP_DESK, SWAP_HELP, SWAP_USD_WARN } from "../constants.js";
import { hashTag } from "../services/requestContext.js";
import type { BalanceResult } from "../services/shared/balance.js";
import { type ActionError, hasDefaultNextStep, nextStepOf } from "../services/shared/errors.js";
import { type Resolution, resolutionOptions, tokenLabel } from "../services/shared/resolver.js";
import { addressAsk } from "../services/shared/sides.js";
import type { EvmStep, NonEvmSourceType } from "../services/shared/sources/types.js";
import { isHubChain } from "../services/sodax.js";
import type { CancelResult } from "../services/swap/cancel.js";
import { DEFAULT_DEADLINE_MINUTES, type SwapQuote } from "../services/swap/quote.js";
import type { NotCancellable } from "../services/swap/status.js";
import type { TrackResult } from "../services/swap/track.js";
import {
  type ActionToolName,
  type CallTool,
  type ConfirmSummary,
  type Decision,
  type Exhausted,
  NONE,
  type Outcome,
  callOnce,
  callRepeated,
  choose,
  exhausted,
  external,
  final,
  ongoing,
  provide,
} from "./nextAction.js";
import { stateDecision } from "./trackDecisions.js";

const TRACK = "sodax_swap_submit_and_track";
const CANCEL = "sodax_swap_cancel";
const PREPARE = "sodax_swap_prepare";

// Retries of a failure that may pass, so a stuck one ends with an answer for the user.
const MAX_CALLS = 10;
// What a failure that names no wait is retried after.
const DEFAULT_RETRY_AFTER_SEC = 30;
// Calls a person's answer leads back to, per reason: an agent answering for the user may never stop on its own.
const MAX_ASKS = 3;

const retryKey = (tool: ActionToolName, ...parts: string[]) => [tool, ...parts].join(":");
/** One workflow's failures, told apart without writing the caller's arguments back. */
const argsDigest = (args: Record<string, unknown>) => hashTag(JSON.stringify(args));

/**
 * A call a person's answer leads to, counted per workflow under a key the answers don't change: a new hash or chain
 * each time still runs out.
 */
export const answered = (call: CallTool, reason: string, onExhausted: Exhausted) =>
  callRepeated(call, { maxAttempts: MAX_ASKS, retryKey: retryKey(call.tool, "ask", reason) }, onExhausted);
// Past the bound: before a send nothing is at stake and the workflow ends; after one, whoever can recover it.
const ENDED = exhausted(NONE, true);
const HELP_DESK = exhausted(external("help_desk"), false);

const giveUp = (what: "swap" | "bridge") =>
  `tell the user this server can't follow the ${what} right now, that they must not send it again, and to give the ${what}'s transaction hash and this result's requestId to ${SODAX_HELP_DESK}.`;

/**
 * Any failure after the user's wallet sent something: one that may pass is the same call again, a few
 * times at most, and none is a reason to send the swap again. Nothing is claimed about the tx: the
 * failure may have come before it was checked.
 */
const afterSendAdvice = (tool: string, sent: string, failure: ActionError, seconds: number, what: "swap" | "bridge") =>
  failure.retryable
    ? `Call ${tool} again in ${seconds} seconds with the same arguments, at most ${MAX_CALLS} times, and don't send the ${sent} again meanwhile. If it still fails, stop: ${giveUp(what)}`
    : `${nextStepOf(failure, what)} The user must not send the ${what} again.`;

/**
 * A hand-off's sentence for a failure that still carries its code's default advice: that advice is written for the
 * code's usual way on (a retry, an answer from the user), never for a hand-off.
 */
const wontPass = (sent: boolean, what: "swap" | "bridge") =>
  sent
    ? `Calling again won't help: ${giveUp(what)}`
    : `Calling again won't help: tell the user the SODAX ${what} service can't do this right now. ${helpFor(what)}`;

export const helpFor = (what: "swap" | "bridge") => (what === "bridge" ? BRIDGE_HELP : SWAP_HELP);

/**
 * A failure that may pass, before anything was sent: the same call again, as often as the action makes it. A throw
 * site's own advice stays; the code's generic one is replaced, as it can't say when or how often.
 */
const beforeSendAdvice = (tool: string, failure: ActionError, seconds: number, what: "swap" | "bridge") => {
  if (!hasDefaultNextStep(failure)) {
    return `${nextStepOf(failure, what)} Retry at most ${MAX_CALLS} times in a row, ${seconds} seconds apart.`;
  }
  const unavailable =
    failure.code === "CHAIN_UNAVAILABLE"
      ? "that chain can't be read right now (error.message names it) and to try again later"
      : `the SODAX ${what} service is unavailable right now`;
  const help = failure.code === "INTERNAL" ? ` ${helpFor(what)}` : "";
  return `Call ${tool} again in ${seconds} seconds with the same arguments, at most ${MAX_CALLS} times in a row. If it still fails, stop: tell the user ${unavailable}.${help}`;
};

// A swap deposits the token the user sends into its hub vault and withdraws the one they receive.
const RESTRICTED = {
  withdrawOnly: "is withdraw-only: use it only as the token the user receives",
  depositOnly: "is deposit-only: use it only as the token the user sends",
} as const;

/** Which tokens a lookup is for: the swap tools' list, or the bridge tools', which differs. */
export type TokenPurpose = "swap" | "bridge";

// The agent knows which call returned UNKNOWN_TOKEN; a lookup of its own is most often for a quote, or a bridge.
const unknownTokenCall = (purpose: TokenPurpose) =>
  `the call that returned UNKNOWN_TOKEN (${purpose === "bridge" ? "sodax_bridge_prepare" : "sodax_swap_price"} if there was none)`;
const useResolved = (purpose: TokenPurpose) =>
  `Pass chain.key and token.address to ${unknownTokenCall(purpose)}; ${purpose === "bridge" ? "an" : "a quote's"} amount stays in token units.`;

// ── Balance and token lookups ───────────────────────────────────────────

/** Built from catalog symbols, chain names and formatted amounts only. */
function balanceNextStep(
  { chain, native, token, accountExists, trustline }: BalanceResult,
  purpose: TokenPurpose,
): string {
  if (accountExists === false) {
    if (token && token.baseUnits !== "0") {
      return `The wallet has no account on ${chain.name} yet (0 ${native.symbol}) but holds ${token.amount} ${token.symbol}; it needs ${native.symbol} sent to it to pay gas there.`;
    }
    return `The wallet has no account on ${chain.name} yet, so it holds nothing there; it needs ${native.symbol} sent to it first.`;
  }
  const isNative = token?.address === native.address;
  // The SDK reads Stellar's native balance less the minimum reserve and selling liabilities.
  const spendable =
    chain.key === ChainKeys.STELLAR_MAINNET ? " spendable (after the account's reserve and open offers)" : "";
  const held = token && !isNative ? ` and ${token.amount} ${token.symbol}` : "";
  const sentences = [`The wallet's balance on ${chain.name}: ${native.amount} ${native.symbol}${spendable}${held}.`];
  if (token && trustline === false) {
    sentences.push(
      `It has no ${token.symbol} trustline; the wallet must add one before it can receive ${token.symbol}.`,
    );
  }
  if (native.baseUnits === "0") {
    sentences.push(`With no ${native.symbol} it likely can't pay gas there.`);
  } else if (isNative) {
    const sending = purpose === "bridge" ? "Bridging" : "Swapping";
    sentences.push(`${sending} ${native.symbol} also takes ${native.symbol} for gas on top of the amount.`);
  }
  return sentences.join(" ");
}

/** A balance read answers on its own: nothing follows from it. */
export const balanceDecision = (balances: BalanceResult, purpose: TokenPurpose = "swap"): Decision =>
  final(balanceNextStep(balances, purpose), NONE);

/**
 * Built from catalog symbols, addresses and chain names only, never from the caller's
 * query or a token's free-text name.
 */
export function resolveNextStep(resolution: Resolution, purpose: TokenPurpose = "swap"): string {
  const chain = resolution.chain.name;
  const listed = `${purpose} token`;
  switch (resolution.status) {
    case "resolved": {
      const { token } = resolution;
      const named = `${token.symbol} on ${chain}`;
      // The same address can be a different token on each chain.
      const found = resolution.matchedBy === "address" ? `That address is ${named}. ` : "";
      const restricted = token.access ? `${named} ${RESTRICTED[token.access]}. ` : "";
      return `${found}${restricted}${useResolved(purpose)}`;
    }
    case "ambiguous": {
      // Two candidates can share a symbol in any case (bridged and native USDC); the address tells them apart.
      const { candidates } = resolution;
      const labels = candidates.map(token => tokenLabel(token, candidates));
      const ask =
        labels.length === 1
          ? `whether they mean ${labels[0]} on ${chain}`
          : `which of ${labels.join(", ")} on ${chain} they mean`;
      return `Ask the user ${ask}, then pass its address to ${unknownTokenCall(purpose)}.`;
    }
    case "not_found": {
      const [first] = resolution.suggestions;
      const nearest = first && `${first.symbol}${first.isNative ? " (the native token)" : ""}`;
      if (resolution.otherChains) {
        const found = resolution.otherChains.map(other => `${other.token.symbol} on ${other.chain.name}`).join(", ");
        // A symbol listed elsewhere may still be a near miss here: WETH on Arbitrum is most likely its ETH.
        if (nearest) {
          return `No ${listed} on ${chain} matches that; it is listed as ${found}, and the nearest on ${chain} is ${nearest}. Ask the user which they mean, then call sodax_resolve_token again with that chain.`;
        }
        return `No ${listed} on ${chain} matches that; it is ${found}. Confirm the chain with the user, then call sodax_resolve_token again with the chain the user confirms.`;
      }
      if (!nearest) return `No ${listed} matches on ${chain}; confirm the chain and token with the user.`;
      return `No ${listed} matches on ${chain}; ask the user whether they mean ${nearest} or another suggestion.`;
    }
  }
}

export function resolveDecision(resolution: Resolution, purpose: TokenPurpose = "swap"): Decision {
  const nextStep = resolveNextStep(resolution, purpose);
  if (resolution.status === "resolved") return final(nextStep, NONE);
  // A pick is looked up again and resolves; a value the user names may not, so that loop is bounded.
  const again = answered(callOnce("sodax_resolve_token", "same"), resolution.status, ENDED);
  const options = resolutionOptions(resolution, { token: "query", chain: "chain" });
  if (options.length === 0) return ongoing(nextStep, provide(["chain", "query"], again));
  return ongoing(nextStep, choose("query", options, again));
}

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

// A smart-contract wallet may not exist, or have the same owner, at its address on another chain.
export const sendsToOwnAddressElsewhere = ({
  from,
  to,
  toAddress,
  fromAddress,
}: { from: { chain: { key: string } }; to: { chain: { key: string } }; toAddress: string; fromAddress: string }) =>
  from.chain.key !== to.chain.key && toAddress.toLowerCase() === fromAddress.toLowerCase();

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
  const approve = allowance
    ? ` Tell them the approve lets ${allowance.spender}, the SODAX swap contract, spend ${allowance.amount} ${allowance.symbol} of theirs.`
    : "";
  const send =
    "chainType" in first
      ? `Once they confirm, have their ${from.chain.name} wallet send the swap step before it expires: ${SIGN_NON_EVM_TX[first.chainType]}.`
      : `Their wallet must be on ${from.chain.name} (chain id ${first.chainId}) to send the steps; switch it there first if it isn't.${approve} Once they confirm, have their wallet send the steps in order before it expires, each mined before the next (a swap sent before its approve is mined fails)${batch}.`;
  return [
    `${show} at ${quote.toAddress}${sameAddress}; the quote expires at ${quote.expiresAt}.${warning}`,
    "Balances aren't checked here; sodax_get_balance reads them.",
    send,
    `Then call sodax_swap_submit_and_track with the quoteId and the swap transaction's hash, even if the quote has expired by then: that call is what submits the swap${isHubChain(from.chain.key) ? "" : ", or starts its refund"}.`,
  ].join(" ");
}

/** Before preparing: what has to send the prepared steps, which this server can't see or check. */
export const walletFirst = (chain: string) =>
  `Preparing needs a wallet tool that can send transactions on ${chain} and report each one mined; if there's none, ask the user to connect their wallet first.`;

/** How a wallet that batches sends a result's `batch` in place of the steps it replaces. */
export const SEND_BATCH =
  " (or, if the wallet batches, wallet_sendCalls with the batch's params plus calls: the {to, value, data} of each step it replaces, in order, once any step it doesn't replace is mined)";

/** What the approve step, if any, lets its spender take. */
export const approveOf = ({ steps }: { steps: readonly { kind: string }[] }) =>
  steps.find((step): step is EvmStep => step.kind === "approve")?.approves;

// How a family's wallet sends the SDK's raw tx (`steps[].tx`; bigints are decimal strings, bytes base64).
export const SIGN_NON_EVM_TX: Record<NonEvmSourceType, string> = {
  NEAR: "one transaction from signerId to params.contractId calling params.method with params.args, attaching params.deposit (yoctoNEAR) and params.gas",
  SOLANA:
    "data is an unsigned v0 transaction (base64) with the user as fee payer, which the wallet signs and sends at once: its blockhash expires in about a minute, and if it expires unsent, call this tool again with the same arguments for a new one",
  STELLAR:
    "data is the transaction envelope (XDR, public network), which the wallet signs and submits; any other transaction from the account first makes it unusable",
  SUI: "data is the transaction as JSON (Transaction.from), with its sender set, which that account's wallet signs and executes",
  INJECTIVE:
    "the wallet signs signedDoc in direct mode (bodyBytes and authInfoBytes in base64) and broadcasts it, or an EIP-712 wallet sends the same contract execution from that account; any other transaction from the account first makes the signed one unusable",
};

/**
 * A price asks for what preparing needs; a ready quote is shown to the user, signed in order, and tracked from the
 * moment its last step is broadcast. Track gets the chain too, so a quote this server lost still has its deposit
 * checked.
 */
export function quoteDecision(quote: SwapQuote): Decision {
  const nextStep = quoteNextStep(quote);
  if (quote.status === "price") return ongoing(nextStep, provide(quote.prepareNeeds, callOnce(PREPARE, "same")));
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
  const afterSend = {
    ...callOnce(TRACK, { quoteId: quote.quoteId }),
    on: "broadcast" as const,
    needs: ["txHash"] as ["txHash"],
  };
  return ongoing(nextStep, {
    type: "confirm",
    summary,
    next: {
      type: "execute",
      chain: from.chain.key,
      stepsAt: "steps",
      ...(quote.batch && { batchAt: "batch" as const }),
      waitFor: "receipt_success",
      expiresAt: quote.expiresAt,
      afterSend,
    },
  });
}

// ── Tracking ────────────────────────────────────────────────────────────

const swapWords = (quoteId: string) =>
  ({ what: "swap", tool: TRACK, prepare: PREPARE, id: { field: "quoteId", value: quoteId } }) as const;

export const trackDecision = (result: TrackResult): Decision => stateDecision(swapWords(result.quoteId), result);

// ── Cancelling ──────────────────────────────────────────────────────────

const NOT_CANCELLABLE: Record<Exclude<NotCancellable, "not_submitted" | "not_on_hub_yet">, [string, Outcome]> = {
  solved: ["The swap is already filled, so there's nothing to cancel.", "succeeded"],
  cancelled: ["The swap is already cancelled: its funds are returned to the user's source address.", "cancelled"],
  refunding: ["The swap is already being refunded to the user's source address, so no cancel is needed.", "refunding"],
};

export function cancelDecision(result: CancelResult): Decision {
  const { txHash, quoteId } = result;
  const args = { txHash, quoteId };
  const noResend = "The user must not send the swap again.";
  switch (result.status) {
    case "not_found":
      return stateDecision({ ...swapWords(quoteId), tool: CANCEL }, { ...result, status: "not_found" });
    case "not_cancellable":
      if (result.reason === "not_submitted") {
        return ongoing(
          `The swap service doesn't have this swap yet, so there's nothing to cancel there: call ${TRACK} with the same txHash and quoteId first, which submits it, and follow its answer. ${noResend}`,
          callOnce(TRACK, args),
        );
      }
      if (result.reason === "not_on_hub_yet") {
        return ongoing(
          `The swap hasn't reached the SODAX hub yet, where a cancel acts: call ${CANCEL} again in about ${DEFAULT_RETRY_AFTER_SEC} seconds with the same arguments. ${noResend}`,
          callOnce(CANCEL, args, DEFAULT_RETRY_AFTER_SEC),
        );
      }
      return final(`${NOT_CANCELLABLE[result.reason][0]} ${noResend}`, NONE, NOT_CANCELLABLE[result.reason][1]);
    case "ready": {
      const [step] = result.steps;
      const send =
        "chainType" in step
          ? `have their ${result.chain?.name ?? "source chain"} wallet send the cancel step: ${SIGN_NON_EVM_TX[step.chainType]}`
          : `have their wallet, on chain id ${step.chainId}, send the cancel step`;
      return ongoing(
        `Once the user confirms they want to cancel, ${send}. Right after it is broadcast, call ${CANCEL} again with the same arguments plus its hash as cancelTxHash. Cancelling costs gas, and one cancel is taken per swap: don't build another.`,
        {
          type: "execute",
          chain: result.chain?.key ?? "",
          stepsAt: "steps",
          waitFor: "receipt_success",
          afterSend: { ...callOnce(CANCEL, args), on: "broadcast", needs: ["cancelTxHash"] },
        },
      );
    }
    case "cancelling":
      return ongoing(
        `The cancel is sent and on its way to the SODAX hub: call ${CANCEL} again in about ${result.retryAfterSec} seconds with the same arguments. The user must not send another cancel or the swap again.`,
        callOnce(CANCEL, { ...args, cancelTxHash: result.cancelTxHash }, result.retryAfterSec),
      );
    case "cancelled":
      return final(
        `The swap is cancelled: its funds are returned to the user's source address. ${noResend}`,
        NONE,
        "cancelled",
      );
    case "cancel_unconfirmed":
      return final(
        `The cancel (${result.cancelTxHash}) was sent, but the swap service doesn't show the swap cancelled. sodax_get_balance on the user's source address shows whether the funds came back; if they haven't, tell the user to give the swap's transaction hash ${txHash} and this result's requestId to ${SODAX_HELP_DESK}. They must not send another cancel or the swap again.`,
        external("help_desk"),
        "unknown",
      );
  }
}

// ── Failures ────────────────────────────────────────────────────────────

/** Which call failed, and the arguments it took. */
export interface FailureContext {
  tool: ActionToolName;
  args: Record<string, unknown>;
}

/** Track and cancel are called once the user's wallet sent something. */
const AFTER_SEND: readonly ActionToolName[] = [TRACK, CANCEL, "sodax_bridge_submit_and_track"];

export function errorDecision(failure: ActionError, { tool, args }: FailureContext): Decision {
  const sent = AFTER_SEND.includes(tool);
  const seconds = Number(failure.details?.retryAfterSec ?? DEFAULT_RETRY_AFTER_SEC);
  // The token tools serve both: their `for` says which.
  const what = tool.startsWith("sodax_bridge_") || args.for === "bridge" ? "bridge" : "swap";
  const advice = sent
    ? afterSendAdvice(tool, tool === CANCEL ? "cancel" : what, failure, seconds, what)
    : nextStepOf(failure, what);
  // The field the throw site named, which the user is asked again; a failure that names none is handed off.
  const named = failure.details?.field;
  const field = typeof named === "string" ? named : undefined;
  const same = (overrides?: Record<string, unknown>) => ({
    ...callOnce(tool, "same"),
    ...(overrides && { args: overrides }),
  });
  // The same call once a person has answered, counted per code: an agent answering for them still stops.
  const answer = (overrides?: Record<string, unknown>) =>
    answered(same(overrides), failure.code, sent ? HELP_DESK : ENDED);
  // After a send, a failure nothing here can fix keeps the hash and goes to whoever can recover it.
  const stuck = (nextStep = hasDefaultNextStep(failure) ? wontPass(sent, what) : advice) =>
    ongoing(nextStep, external(sent ? "help_desk" : "service_unavailable"));
  // After a send, a user who can't answer is sent to whoever can recover the swap.
  const declined = sent ? HELP_DESK : undefined;
  const askFor = (fields: string[]) => ongoing(advice, provide(fields, answer(), declined));
  const pick = (onDecline = declined) => {
    if (!field) return stuck();
    const options = failure.hint?.options ?? [];
    return options.length > 0 ? ongoing(advice, choose(field, options, answer(), onDecline)) : askFor([field]);
  };
  // This call's own failures, whatever their codes: a flaky upstream alternating 503 and 429 still runs out.
  const key = retryKey(tool, argsDigest(args));
  switch (failure.code) {
    case "INTERNAL":
    case "RATE_LIMITED":
    case "CHAIN_UNAVAILABLE":
    case "UPSTREAM_UNAVAILABLE":
      // Its throw site says it won't pass: the same build fails the same way.
      if (!failure.retryable) return stuck();
      // The same call again, counted while it keeps failing in a row.
      return ongoing(
        sent ? advice : beforeSendAdvice(tool, failure, seconds, what),
        callRepeated(
          callOnce(tool, "same", seconds),
          { maxAttempts: MAX_CALLS, retryKey: key, consecutive: true },
          sent ? HELP_DESK : exhausted(external("service_unavailable"), false),
        ),
      );
    case "UNKNOWN_TOKEN":
      // A token this server can't read for the wallet: nothing the user picks changes that.
      if (failure.details?.reason === "unreadable") return final(advice, NONE);
      return pick();
    case "UNSUPPORTED_CHAIN":
    case "UNSUPPORTED_SOURCE":
    case "RESTRICTED_TOKEN":
      return pick();
    case "INVALID_TX_HASH": {
      const format = failure.details?.format;
      return field
        ? ongoing(advice, provide([{ name: field, ...(typeof format === "string" && { format }) }], answer(), declined))
        : stuck();
    }
    case "INVALID_ADDRESS": {
      const missing = failure.details?.missing;
      if (Array.isArray(missing)) return askFor(missing.map(String));
      return field ? askFor([field]) : stuck();
    }
    case "QUOTE_MISMATCH":
      // A cancel offers the tx its quote was used for; a user whose swap it isn't gives that swap's own quoteId.
      if (failure.hint?.options) return pick(exhausted(provide(["quoteId"], answer(), declined), false));
      return field ? askFor([field]) : stuck();
    case "INVALID_AMOUNT":
    case "QUOTE_NOT_FOUND":
    case "PRICE_OFF_MARKET":
      return field ? askFor([field]) : stuck();
    case "AMOUNT_TOO_LOW": {
      const { suggestedAmount, symbol } = failure.details ?? {};
      if (typeof suggestedAmount === "string" && typeof symbol === "string") {
        return ongoing(advice, {
          type: "confirm",
          summary: { kind: "amount", amount: suggestedAmount, symbol },
          next: answer({ amount: suggestedAmount }),
        });
      }
      return ongoing(advice, provide(["amount"], answer(), declined));
    }
    case "DEADLINE_TOO_SHORT": {
      const minutes = Number(args.deadlineMinutes);
      // Retried once, at the default: a longer deadline than that means the builds are slow, not the deadline short.
      if (tool === PREPARE && minutes < DEFAULT_DEADLINE_MINUTES) {
        return ongoing(
          advice,
          callRepeated(
            same({ deadlineMinutes: DEFAULT_DEADLINE_MINUTES }),
            { maxAttempts: 1, retryKey: `${key}:deadline` },
            exhausted(external("service_unavailable"), false),
          ),
        );
      }
      if (sent) return stuck();
      return ongoing(
        `Preparing the ${what} took too long to leave time to send it: tell the user the ${what} service is slow right now, and to come back later.`,
        external("service_unavailable"),
      );
    }
    case "SWAP_REJECTED":
    case "BRIDGE_REJECTED":
      switch (failure.details?.reason) {
        case "no_route":
        case "no_liquidity":
        case "amount_too_large":
          // Track and cancel take no amount: after a send there's nothing to ask for.
          return sent ? stuck() : ongoing(advice, provide(["amount", { name: "toToken", optional: true }], answer()));
        case "not_bridgeable":
          return pick();
        case "same_chain":
        case "above_limit":
          return field && !sent ? askFor([field]) : stuck();
        case "wallet_cannot_build":
          return failure.hint?.balance ? ongoing(advice, callOnce("sodax_get_balance", failure.hint.balance)) : stuck();
        case "trustline_room":
          return ongoing(advice, external("wallet_setup", answer()));
        default:
          if (sent) return stuck();
          // The workflow ends: a try with other inputs is a new one.
          return final(
            hasDefaultNextStep(failure)
              ? `Tell the user the ${what} service refused this ${what}, so nothing was prepared. If they want to try again, check the tokens, amount and addresses with them and start over.`
              : advice,
            NONE,
          );
      }
    case "SWAP_MISMATCH":
    case "BRIDGE_MISMATCH":
      // Built wrong: never signed. After a send (a cancel built wrong), the swap itself still stands.
      return sent ? stuck() : final(advice, NONE);
    case "DESTINATION_NOT_READY":
      return ongoing(advice, external("destination_not_ready", answer()));
    case "API_KEY_REQUIRED":
    case "QUOTE_KEY_MISMATCH":
      return ongoing(advice, external("api_key"));
    case "SECRET_REJECTED":
      return ongoing(advice, external("secret_exposed", field ? provide([field], answer()) : undefined));
  }
}
