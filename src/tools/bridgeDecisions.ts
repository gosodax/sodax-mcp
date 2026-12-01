/**
 * What follows each bridge tool result, as `nextAction` and the `nextStep` sentence that says the same, built by one
 * decision so the two can't disagree. Failures go through the swap tools' `errorDecision`, which handles the bridge's
 * own codes.
 */

import type { BridgeDestinations, BridgePairs } from "../services/bridge/pair.js";
import type { BridgePreview, BridgeQuote, PartnerFeeAmount } from "../services/bridge/prepare.js";
import type { BridgeTrack } from "../services/bridge/track.js";
import { addressAsk } from "../services/shared/sides.js";
import { type ConfirmSummary, type Decision, NONE, callOnce, choose, final, ongoing, provide } from "./nextAction.js";
import { SEND_BATCH, SIGN_NON_EVM_TX, approveOf, sendsToOwnAddressElsewhere, walletFirst } from "./swapDecisions.js";
import { stateDecision } from "./trackDecisions.js";

const TOKENS = "sodax_bridge_tokens";
const TRACK = "sodax_bridge_submit_and_track";
const PREVIEW = "sodax_bridge_preview";
const PREPARE = "sodax_bridge_prepare";

type Sides = { from: { symbol: string }; to: { symbol: string } };

const hasFee = (fee: PartnerFeeAmount) => fee.amount !== "0";
const feeText = (fee: PartnerFeeAmount) =>
  hasFee(fee) ? `, including a ${fee.amount} ${fee.symbol} partner fee,` : "";
/** A pair whose symbols differ arrives as another token: the user hears it before choosing or signing. */
const tokenChange = ({ from, to }: Sides) =>
  from.symbol === to.symbol ? "" : ` (${to.symbol} is a different token from ${from.symbol})`;

/** What else the user pays: no fee of the bridge's own, and the source chain's gas, which the wallet sets. */
const costs = ({ partnerFee, networkFee, from }: BridgePreview | BridgeQuote) =>
  `The bridge charges no fee of its own${hasFee(partnerFee) ? " beyond that partner fee" : ""}; the wallet pays the gas on ${from.chain.name}${networkFee.paidIn ? ` in ${networkFee.paidIn}` : ""}, which isn't estimated here.`;

/** The chains a source bridges to; the user picks one, and its pairs come next. */
export function destinationsDecision({ from, destinations }: BridgeDestinations): Decision {
  if (destinations.length === 0) return final(`Nothing on ${from.name} bridges to another chain.`, NONE);
  const listed = destinations.map(({ chain, symbols }) => `${chain.name} (${symbols.join(", ")})`);
  const options = destinations.map(({ chain }) => ({
    label: chain.name,
    args: { fromChain: from.key, toChain: chain.key },
  }));
  return ongoing(
    `From ${from.name}, tokens bridge to ${listed.join("; ")}. Ask the user which chain to bridge to, then call ${TOKENS} with the chosen option's args.`,
    choose("toChain", options, callOnce(TOKENS, "same")),
  );
}

/** What bridges between two chains answers on its own; the user picks a pair to preview or prepare. */
export function pairsDecision({ from, to, pairs }: BridgePairs): Decision {
  if (pairs.length === 0) {
    return final(`Nothing on ${from.name} bridges to ${to.name}: ask the user which other chain to bridge to.`, NONE);
  }
  const labels = pairs.map(pair => `${pair.from.symbol} to ${pair.to.symbol}`);
  const options = pairs.map((pair, i) => {
    const twin = labels.filter(label => label === labels[i]).length > 1;
    const label = twin ? `${labels[i]} (${pair.from.address} to ${pair.to.address})` : labels[i];
    return {
      label: `${label}${tokenChange(pair)}`,
      args: { fromChain: from.key, fromToken: pair.from.address, toChain: to.key, toToken: pair.to.address },
    };
  });
  return ongoing(
    `From ${from.name} to ${to.name}, these bridge: ${options.map(option => option.label).join(", ")}. Ask the user to choose a pair and the amount to send, then call ${PREVIEW} with the chosen option's args and that amount in token units.`,
    choose("pair", options, provide(["amount"], callOnce(PREVIEW, "same"))),
  );
}

/** A preview asks for what preparing needs, then prepares with the same arguments. */
export function previewDecision(preview: BridgePreview): Decision {
  const { from, to, partnerFee, maxAmount, prepareNeeds } = preview;
  const needed = prepareNeeds.map(field => addressAsk(field, from.chain.name, to.chain.name));
  return ongoing(
    [
      `Show the user they would send ${from.amount} ${from.symbol} on ${from.chain.name}${feeText(partnerFee)} and receive ${to.amount} ${to.symbol} on ${to.chain.name}${tokenChange(preview)}; at most ${maxAmount} ${from.symbol} can be bridged on this route now.`,
      costs(preview),
      `Once the user is ready to sign, call ${PREPARE} with the same arguments plus ${needed.join(" and ")}.`,
      walletFirst(from.chain.name),
    ].join(" "),
    provide(prepareNeeds, callOnce(PREPARE, "same")),
  );
}

/** What the wallet's balance, read when preparing, means for sending. */
function balanceText({ balance, warnings, from, networkFee }: BridgeQuote): string {
  if (!balance)
    return `The wallet's balance on ${from.chain.name} couldn't be read; sodax_get_balance with for: bridge reads it.`;
  const short = [
    warnings.includes("balance_short") &&
      `it holds ${balance.token} ${from.symbol} on ${from.chain.name}, less than the ${from.amount} to send, so the bridge would fail`,
    warnings.includes("no_gas") && `it holds no ${networkFee.paidIn ?? "native token"} on ${from.chain.name} for gas`,
  ].filter(Boolean);
  return short.length > 0 ? `Tell the user before they sign: ${short.join(", and ")}.` : "";
}

function prepareNextStep(quote: BridgeQuote): string {
  const { from, to } = quote;
  const sameAddress = sendsToOwnAddressElsewhere(quote)
    ? ` (the sender's own address: make sure they control it on ${to.chain.name})`
    : "";
  const [first] = quote.steps;
  const allowance = approveOf(quote);
  const approve = allowance
    ? ` Tell them the approve lets ${allowance.spender}, the SODAX bridge's spender, spend ${allowance.amount} ${allowance.symbol} of theirs.`
    : "";
  const steps =
    quote.steps.length > 1
      ? "the steps in order, each mined before the next (a bridge sent before its approve is mined fails)"
      : "the bridge step";
  const send =
    "chainType" in first
      ? `Once they confirm, have their ${from.chain.name} wallet send the bridge step: ${SIGN_NON_EVM_TX[first.chainType]}.`
      : `Their wallet must be on ${from.chain.name} (chain id ${first.chainId}); switch it there first if it isn't.${approve} Once they confirm, have their wallet send ${steps}${quote.batch ? SEND_BATCH : ""}.`;
  return [
    `Show the user they send ${from.amount} ${from.symbol} on ${from.chain.name}${feeText(quote.partnerFee)} and receive ${to.amount} ${to.symbol} on ${to.chain.name}${tokenChange(quote)} at ${quote.toAddress}${sameAddress}.`,
    balanceText(quote),
    costs(quote),
    send,
    `Send before ${quote.expiresAt}: there's no on-chain deadline, but a bridge sent later is no longer checked against the route's limit, so prepare again instead.`,
    `Right after the bridge step is broadcast, call ${TRACK} with the bridgeId and its hash, even if expiresAt has passed by then: that call is what submits the bridge.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** A ready bridge is shown to the user, signed in order, and tracked from the moment its last step is broadcast. */
export function prepareDecision(quote: BridgeQuote): Decision {
  const { from, to } = quote;
  const allowance = approveOf(quote);
  const summary: ConfirmSummary = {
    kind: "bridge",
    bridgeId: quote.bridgeId,
    expiresAt: quote.expiresAt,
    send: { amount: from.amount, symbol: from.symbol, chain: from.chain.key },
    receive: { amount: to.amount, symbol: to.symbol, chain: to.chain.key },
    recipient: quote.toAddress,
    partnerFee: quote.partnerFee,
    ...(allowance && { approve: { spender: allowance.spender, amount: allowance.amount, symbol: allowance.symbol } }),
    warnings: quote.warnings,
  };
  const afterSend = {
    ...callOnce(TRACK, { bridgeId: quote.bridgeId }),
    on: "broadcast" as const,
    needs: ["txHash"] as ["txHash"],
  };
  return ongoing(prepareNextStep(quote), {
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

/** What follows a tracked bridge: the states and decisions a swap has (`trackDecisions.ts`), in a bridge's words. */
export const trackDecision = (result: BridgeTrack): Decision =>
  stateDecision(
    { what: "bridge", tool: TRACK, prepare: PREPARE, id: { field: "bridgeId", value: result.bridgeId } },
    result,
  );
