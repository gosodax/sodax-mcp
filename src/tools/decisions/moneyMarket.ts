/**
 * Each money market tool result's decision. What is its own is said here: a position belongs to the chain and address
 * it was supplied from, a reserve is bounded per chain as well as in all, and a payout by a limit every user shares.
 */

import { HEALTH_FACTOR_WARN } from "../../services/moneyMarket/guards.js";
import { shownHealthFactor } from "../../services/moneyMarket/position.js";
import type { Market, MarketFilter } from "../../services/moneyMarket/reserves.js";
import type { MmTrack } from "../../services/moneyMarket/track.js";
import type { HealthFactors, MmPosition, MmQuestion, MmQuote } from "../../services/moneyMarket/types.js";
import { type ConfirmSummary, type Decision, askOptions, done, ongoing } from "../nextAction.js";
import { SEND_BATCH, SIGN_NON_EVM_TX, approveOf, approveText, sendsToOwnAddressElsewhere } from "./common.js";
import { helpDesk, stateDecision } from "./track.js";

const MARKETS = "sodax_mm_markets";
const POSITION = "sodax_mm_position";
const TRACK = "sodax_mm_submit_and_track";
const PREPARE = {
  supply: "sodax_mm_supply_prepare",
  withdraw: "sodax_mm_withdraw_prepare",
  borrow: "sodax_mm_borrow_prepare",
  repay: "sodax_mm_repay_prepare",
} as const;

const OWNERSHIP =
  "A position belongs to the chain and address it was supplied from: the same address has a separate one per chain.";

const CHAIN_FIGURES =
  "Each chain row says what that chain can still take and give: supply.room is what can still be supplied from it (null: no cap; supported false: nothing), and payout.available what can be paid out to it now, the smaller of what SODAX holds of the token for that chain and the chain's rate limit, which every user shares and which refills over time. With rateLimitUnchecked the chain's rate limit can't be read here (only an EVM chain's can): available is what SODAX holds alone, and a payout may wait for the limit to refill. A payout of null is a chain nothing is paid out to here, or, with payoutUnread, one that couldn't be read just now.";

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** A health factor in words, as a position shows it (`shownHealthFactor`). */
const factorText = (factor: number | null) =>
  factor === null ? "none (no debt)" : shownHealthFactor(factor).toFixed(2);

// ── Reads ───────────────────────────────────────────────────────────────

export function marketsDecision(markets: Market[], filter: MarketFilter): Decision {
  const narrowed = filter.chain !== undefined || filter.token !== undefined;
  if (markets.length === 0) {
    const open = filter.action ? ` that is open for a ${filter.action} now` : "";
    const wider = filter.action ? ` Without action, ${MARKETS} also lists the reserves closed for it.` : "";
    return done(
      `No money market reserve matches${open}.${wider} sodax_resolve_token with for: moneyMarket finds a token by name on a chain.`,
    );
  }
  const readOnly = markets.some(market => market.readOnly)
    ? " A reserve marked readOnly has no token these tools can move: show its figures only."
    : "";
  const figures = narrowed
    ? ` ${CHAIN_FIGURES}`
    : ` The per-chain figures (how much can be supplied from a chain and paid out to it now) are left out of a full list: call ${MARKETS} again with a chain or a token for them.`;
  return done(
    `Show the user the ${plural(markets.length, "reserve")}: what a supply earns and a borrow costs a year, how much of its value can be borrowed against it (ltvPercent; collateral false: none), its liquidity left and its caps.${figures}${readOnly} ${POSITION} reads what an address already has; ${PREPARE.supply} and ${PREPARE.borrow} prepare a supply or a borrow for the user's wallet to sign.`,
  );
}

export function positionDecision({ chain, summary }: MmPosition, rows: number): Decision {
  if (rows === 0) {
    return done(
      `This address has no money market position through ${chain.name}. ${OWNERSHIP} If it supplied from another chain, read that one.`,
    );
  }
  const factor = summary.healthFactor;
  const health =
    factor === null
      ? "It has no debt, so no health factor."
      : `Its health factor is ${factorText(factor)}: under 1 the position can be liquidated${factor < HEALTH_FACTOR_WARN ? ", and it is close; a repay or more collateral raises it" : ""}.`;
  return done(
    `Show the user what they supplied and borrowed through ${chain.name}, each row in its token and USD, and what they can still borrow (availableToBorrowUsd). ${health} ${OWNERSHIP} A withdraw, borrow or repay of this one is signed on ${chain.name} from this address (${PREPARE.withdraw}, ${PREPARE.borrow}, ${PREPARE.repay}); ${MARKETS} shows each reserve's rates and limits.`,
  );
}

// ── Prepare ─────────────────────────────────────────────────────────────

const ACCOUNT = "their SODAX account on Sonic (the hub wallet SODAX keeps for that address and chain)";

const healthText = ({ before, after }: HealthFactors) =>
  ` The position's health factor goes from ${factorText(before)} to ${factorText(after)}; under 1 it can be liquidated.`;

/** A payout to the signer's own address on another chain: a contract wallet may not be theirs there. */
const paysOwnAddressElsewhere = ({ chain, receive, toAddress, address }: MmQuote | MmQuestion) =>
  receive !== undefined &&
  toAddress !== undefined &&
  sendsToOwnAddressElsewhere({ from: { chain }, to: receive, toAddress, fromAddress: address });

/** What the user agrees to: the amounts, and for a payout that nothing leaves the wallet. */
function showText(quote: MmQuote | MmQuestion): string {
  const { action, chain, send, receive, healthFactor } = quote;
  const health = healthFactor ? healthText(healthFactor) : "";
  if (send) {
    const allowance = quote.status === "ready" ? approveOf(quote) : undefined;
    const what =
      action === "supply"
        ? `supply ${send.amount} ${send.symbol} from ${chain.name} to the SODAX money market, where it is held in the position of this address and chain, not in the wallet`
        : `repay ${send.amount} ${send.symbol} of their money market debt from ${chain.name}`;
    const max = quote.max
      ? " That is the whole debt as read just now: interest since may leave a little dust owed, which sodax_mm_position shows."
      : "";
    return `Show the user they ${what}.${max}${health}${allowance ? approveText(allowance) : ""}`;
  }
  if (!receive) return "";
  const own = paysOwnAddressElsewhere(quote)
    ? ` (their own address: make sure they control it on ${receive.chain.name})`
    : "";
  const what =
    action === "borrow"
      ? `borrow ${receive.amount} ${receive.symbol} against their position, a debt that accrues interest`
      : `withdraw ${receive.amount} ${receive.symbol} from their position${quote.max ? " (everything supplied, as read just now)" : ""}`;
  const unchecked = quote.payoutUnchecked
    ? ` SODAX holds the amount for ${receive.chain.name}, but ${receive.chain.name}'s rate limit, which every user's payouts share, can't be read here: if it is used up, the payout waits until it refills.`
    : "";
  return `Before their wallet opens, tell the user: they ${what}, paid out on ${receive.chain.name} to ${quote.toAddress}${own}; their wallet on ${chain.name} signs a message to ${ACCOUNT}, so no token leaves the wallet and it shows no amount.${health}${unchecked}`;
}

/** The same withdraw or borrow again, as its result names it, with the user's yes. */
function acceptedCall(quote: MmQuestion) {
  const { receive } = quote;
  return {
    tool: PREPARE[quote.action],
    args: {
      chain: quote.chain.key,
      address: quote.address,
      ...(receive && {
        token: receive.address,
        amount: quote.max ? "max" : receive.amount,
        toChain: receive.chain.key,
      }),
      ...(quote.toAddress && { toAddress: quote.toAddress }),
      acceptLowHealthFactor: true,
    },
  };
}

/**
 * A ready action is shown to the user, signed in order, and tracked from the moment its last step is broadcast. A
 * withdraw or a borrow that lowers the health factor to under the warn line is a question first, until the user said
 * yes: the prepare decides that, and builds no step for it.
 */
export function prepareDecision(quote: MmQuote | MmQuestion): Decision {
  const { action, chain, send, receive, confirm } = quote;
  if (quote.status === "confirm") {
    const { confirm } = quote;
    const after = factorText(confirm.healthFactor.after);
    const question = `This ${action} leaves the health factor at ${after}, under ${confirm.below}: liquidation gets closer as prices move. Do you want to go ahead?`;
    return ongoing(
      `${showText(quote).replace("Before their wallet opens, tell", "Tell")} That is under ${confirm.below}, where liquidation gets closer as prices move: nothing is prepared to sign yet. Ask the user "${question}"; only if they say yes, make the option's call, which returns the step to sign. A smaller amount leaves the health factor higher.`,
      askOptions(question, [{ label: `Yes, prepare the ${action}`, call: acceptedCall(quote) }]),
    );
  }
  const [first] = quote.steps;
  const allowance = approveOf(quote);
  const ownAddress = paysOwnAddressElsewhere(quote);
  const steps = quote.steps.length > 1 ? "the steps in order, each mined before the next" : `the ${action} step`;
  const sendSteps =
    "chainType" in first
      ? `Once they confirm, have their ${chain.name} wallet send the ${action} step: ${SIGN_NON_EVM_TX[first.chainType]}.`
      : `Once they confirm, have their wallet on ${chain.name} (chain id ${first.chainId}) send ${steps}${quote.batch ? SEND_BATCH : ""}.`;
  const agreed = confirm
    ? ` The user agreed to a health factor of ${factorText(confirm.healthFactor.after)}, under ${confirm.below}: say it once more with the amounts.`
    : "";
  const nextStep = [
    `${showText(quote)}${agreed}`,
    sendSteps,
    `Send before ${quote.expiresAt}; past it, prepare again${allowance ? " (an approve already mined still counts)" : ""}.`,
    `Right after the ${action} step is broadcast, call ${TRACK} with the actionId and its hash${allowance ? ", not the approve's" : ""}, even past expiresAt: it hands the transaction to the SODAX relay.`,
  ].join(" ");
  const amountOf = (leg: NonNullable<MmQuote["send"]>) => ({
    amount: leg.amount,
    symbol: leg.symbol,
    chain: leg.chain.key,
  });
  const summary: ConfirmSummary = {
    kind: "moneyMarket",
    action,
    actionId: quote.actionId,
    expiresAt: quote.expiresAt,
    ...(send && { send: amountOf(send) }),
    ...(receive && { receive: amountOf(receive) }),
    ...(quote.toAddress && { recipient: quote.toAddress }),
    ...(quote.healthFactor && { healthFactor: quote.healthFactor }),
    ...(allowance && { approve: { spender: allowance.spender, amount: allowance.amount, symbol: allowance.symbol } }),
    warnings: [
      ...(confirm ? (["low_health_factor"] as const) : []),
      ...(ownAddress ? (["own_address_other_chain"] as const) : []),
      ...(quote.max ? (["max_as_read"] as const) : []),
    ],
  };
  return ongoing(nextStep, {
    type: "wallet_send",
    chain: chain.key,
    stepsAt: "steps",
    ...(quote.batch && { batchAt: "batch" as const }),
    confirm: summary,
    expiresAt: quote.expiresAt,
    afterSend: { tool: TRACK, args: { actionId: quote.actionId }, needs: "txHash" },
  });
}

// ── Track ───────────────────────────────────────────────────────────────

/**
 * The hub ran the transaction and the pool didn't do the action. Nothing is refunded here as an intent's funds are:
 * what a supply or a repay sent stays in the user's hub wallet until SODAX moves it; a borrow or a withdraw sent
 * nothing.
 */
function hubRefused({ txHash, action, stranded }: MmTrack): Decision {
  const what = action ?? "money market action";
  const sentIn = action === "supply" || action === "repay";
  const where = stranded
    ? `The user's SODAX hub wallet (${stranded.hubWallet}) now holds ${stranded.amount} ${stranded.symbol}, which the ${what} sent there and the pool didn't take`
    : `What the ${what} sent sits in the user's SODAX hub wallet, not in their own wallet or in the pool`;
  const funds = sentIn
    ? `${where}. It doesn't come back by itself, and it isn't lost: SODAX support can recover it`
    : `It paid nothing out and took nothing from the position, and trying again from here won't change that: SODAX support can say why`;
  return done(
    `The SODAX hub ran this ${what}'s transaction, but the lending pool did not carry it out. ${funds}. Tell the user to ${helpDesk(txHash)}. The user must not send the ${what} again.`,
    sentIn ? "held" : "failed",
  );
}

/**
 * What follows a tracked money market action: the states the other products have (`track.ts`), in the action's own
 * name. Its own are the two a pool decides: a supply or a repay ends on the hub, where only the position shows it,
 * and an action the pool didn't do goes to a person. Nothing is cancelled and nothing returns by itself.
 */
export function trackDecision(result: MmTrack): Decision {
  const { action, chain } = result;
  if (result.status === "needs_support" && result.reason === "hub_refused") return hubRefused(result);
  if (result.status === "delivered" && (action === "supply" || action === "repay")) {
    const hub = result.hubTxHash ? ` (hub transaction ${result.hubTxHash})` : "";
    const through = chain ? `${chain.name} and the address that sent it` : "the chain and address that sent it";
    return done(
      action === "supply"
        ? `The supply is complete${hub}: the user's money market position now holds it. Tell the user ${POSITION} with ${through} shows it; their wallet's balance won't, as the tokens are in the pool.`
        : `The repay is complete${hub}: the user's debt is down by it. ${POSITION} with ${through} shows what is still owed and the health factor now.`,
      "succeeded",
    );
  }
  // A payout with no toChain went back to the chain it was signed on.
  return stateDecision(
    { product: "moneyMarket", what: action, tool: TRACK, id: result.actionId },
    { ...result, toChain: result.toChain ?? chain },
  );
}
