/**
 * Each money market tool result's decision. What is its own is said here: a position belongs to a chain and an
 * address (those it was supplied from, unless a supply named others), a reserve is bounded per chain as well as in
 * all, and a payout by a limit every user shares.
 */

import { HEX_64 } from "../../constants.js";
import { HEALTH_FACTOR_MIN, HEALTH_FACTOR_WARN } from "../../services/moneyMarket/guards.js";
import {
  type MmPositions,
  collateralDropToLiquidation,
  shownHealthFactor,
} from "../../services/moneyMarket/position.js";
import type { Market, MarketFilter } from "../../services/moneyMarket/reserves.js";
import { isMmChain } from "../../services/moneyMarket/sources.js";
import type { MmTrack } from "../../services/moneyMarket/track.js";
import { type HealthFactors, type MmPosition, type MmQuote, isInAction } from "../../services/moneyMarket/types.js";
import type { Step } from "../../services/shared/sources/types.js";
import { formatUnits } from "../../services/shared/units.js";
import { type ConfirmSummary, type Decision, done } from "../nextAction.js";
import {
  HUB_ACCOUNT,
  approveField,
  approveOf,
  approveText,
  legOf,
  sendStepsText,
  sendsToOwnAddressElsewhere,
  walletSend,
} from "./common.js";
import { PRODUCT_TOOLS } from "./products.js";
import { helpDesk, stateDecision } from "./track.js";

const MARKETS = "sodax_mm_markets";
const POSITION = "sodax_mm_position";
const TRACK = PRODUCT_TOOLS.moneyMarket.track;
const PREPARE = {
  supply: "sodax_mm_supply_prepare",
  withdraw: "sodax_mm_withdraw_prepare",
  borrow: "sodax_mm_borrow_prepare",
  repay: "sodax_mm_repay_prepare",
} as const;

const OWNERSHIP =
  "A position belongs to a chain and an address, those it was supplied from unless a supply named others: the same address has a separate one per chain.";
/** A read without a chain covers one address: the user's wallets of other families have their own. */
const OTHER_WALLETS = `A wallet of another family (a Solana, NEAR or Sui one beside an EVM one) has its own address and positions: ${POSITION} reads each address the user has.`;

const CHAIN_FIGURES =
  "Each chain row says what that chain can still take and give: supply.room is what can still be supplied from it now, the smaller of the chain's room in the vault and the reserve's cap (null: no cap; supported false: nothing; supply null: no supply starts from that chain here), and payout.available what can be paid out to it now, the smaller of what SODAX holds of the token for that chain and the chain's rate limit, which every user shares and which refills over time. With rateLimitUnchecked the chain's rate limit can't be read here (only an EVM chain's can): available is what SODAX holds alone, and a payout can't be delivered while the limit is used up. A payout of null is a chain nothing is paid out to here, or, with payoutUnread, one that couldn't be read just now. On Sonic a reserve's vault token itself moves as it is: no vault bounds it, so its supply.room is the reserve's cap and its payout.available is null, bounded by the reserve alone.";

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

/** Every chain's position of an address, from one read without a chain. */
export function positionsDecision({ chainsRead, positions, unread }: MmPositions): Decision {
  const failed =
    unread.length > 0
      ? ` ${unread.map(({ name }) => name).join(", ")} couldn't be read just now: say so, and don't take it as empty; ${POSITION} with that chain reads it again.`
      : "";
  if (positions.length === 0) {
    return done(
      `This address has no money market position on any of the ${plural(chainsRead.length, "chain")} read (chainsRead).${failed} ${OWNERSHIP} ${OTHER_WALLETS} ${MARKETS} shows what can be supplied.`,
    );
  }
  const chains = positions.map(({ chain }) => chain.name).join(", ");
  return done(
    `Show the user each position (${chains}): what it supplied and borrowed, each row in its token and USD, and its health factor; under 1 a position can be liquidated.${failed} ${OWNERSHIP} ${OTHER_WALLETS} For the most a withdraw or a borrow of one can be, call ${POSITION} again with its chain.`,
  );
}

/** `floor`: the health factor the max figures leave the position at, at the least. */
export function positionDecision(
  { chain, address, summary }: MmPosition,
  rows: number,
  floor = HEALTH_FACTOR_MIN,
): Decision {
  if (rows === 0) {
    // Without a chain a 64-hex address is refused: it reads as a private key too.
    const elsewhere = HEX_64.test(address) ? "" : ` ${POSITION} without a chain finds its positions on every chain.`;
    return done(`This address has no money market position through ${chain.name}. ${OWNERSHIP}${elsewhere}`);
  }
  const factor = summary.healthFactor;
  const health =
    factor === null
      ? "It has no debt, so no health factor."
      : `Its health factor is ${factorText(factor)}: under 1 the position can be liquidated${factor < HEALTH_FACTOR_WARN ? ", and it is close; a repay or more collateral raises it" : ""}.${factor > 1 ? ` Every collateral price falling by ${collateralDropToLiquidation(factor)}%, debt's prices as they are, takes it there.` : ""}`;
  const edge =
    floor > HEALTH_FACTOR_MIN
      ? `maxWithdraw and maxBorrow leave the health factor at ${floor} at the least.`
      : `maxWithdraw and maxBorrow go as far as a health factor of ${HEALTH_FACTOR_MIN}, the edge of liquidation, where a price move or interest can refuse them on the hub: for room, read again with targetHealthFactor (${HEALTH_FACTOR_WARN} is where a prepare stops warning).`;
  const acts = isMmChain(chain.key)
    ? `A withdraw or a borrow of this one is signed on ${chain.name} from this address (${PREPARE.withdraw}, ${PREPARE.borrow}); a repay (${PREPARE.repay}) can come from any chain one starts from, naming this one as toChain and this address as toAddress.`
    : `These tools can only read a position on ${chain.name}: none of its actions can be signed or paid here yet.`;
  return done(
    `Show the user what they supplied and borrowed through ${chain.name}, each row in its token and USD, and what they can still borrow (availableToBorrowUsd). ${health} ${edge} ${OWNERSHIP} ${acts} ${MARKETS} shows each reserve's rates and limits.`,
  );
}

// ── Prepare ─────────────────────────────────────────────────────────────

const healthText = ({ before, after }: HealthFactors) =>
  ` The position's health factor goes from ${factorText(before)} to ${factorText(after)}; under 1 it can be liquidated.`;

/**
 * A payout to, or a position of, the signer's own address on another chain: a contract wallet may not be theirs
 * there.
 */
function paysOwnAddressElsewhere({ chain, receive, toAddress, position, address }: MmQuote): boolean {
  const other =
    position ?? (receive && toAddress !== undefined ? { chain: receive.chain, address: toAddress } : undefined);
  return (
    other !== undefined &&
    sendsToOwnAddressElsewhere({ from: { chain }, to: other, toAddress: other.address, fromAddress: address })
  );
}

/** What the user agrees to: the amounts, and for a payout that nothing leaves the wallet. */
function showText(quote: MmQuote): string {
  const { action, chain, send, receive, healthFactor } = quote;
  const health = healthFactor ? healthText(healthFactor) : "";
  if (send) {
    const allowance = approveOf(quote);
    const { position } = quote;
    const own = paysOwnAddressElsewhere(quote)
      ? `, their own address: make sure they control it on ${position?.chain.name}`
      : "";
    const whose = position
      ? `the position of ${position.address} on ${position.chain.name} (only that address can withdraw it, signing on ${position.chain.name}${own})`
      : "the position of this address and chain";
    const what =
      action === "supply"
        ? `supply ${send.amount} ${send.symbol} from ${chain.name} to the SODAX money market, where it is held in ${whose}, not in the wallet`
        : position
          ? `repay ${send.amount} ${send.symbol} of the money market debt of ${whose} from ${chain.name}`
          : `repay ${send.amount} ${send.symbol} of their money market debt from ${chain.name}`;
    const max = !quote.max
      ? ""
      : action === "supply"
        ? " That is the wallet's whole balance as read just now: if it falls before the send, the deposit fails and nothing moves; if it grows, the rest stays in the wallet."
        : " That is the whole debt as read just now: interest since may leave a little dust owed, which sodax_mm_position shows.";
    return `Show the user they ${what}.${max}${health}${allowance ? approveText(allowance) : ""}`;
  }
  if (!receive) return "";
  const own = paysOwnAddressElsewhere(quote)
    ? ` (their own address: make sure they control it on ${receive.chain.name})`
    : "";
  const what =
    action === "borrow"
      ? quote.partnerFee && quote.debt
        ? `borrow ${quote.debt.amount} ${quote.debt.symbol} against their position, a debt that accrues interest, and get ${receive.amount} ${receive.symbol} once a ${quote.partnerFee.amount} ${receive.symbol} partner fee is taken from it`
        : `borrow ${receive.amount} ${receive.symbol} against their position, a debt that accrues interest`
      : `withdraw ${receive.amount} ${receive.symbol} from their position${quote.max ? " (everything supplied, as read just now)" : ""}`;
  const unchecked = quote.payoutUnchecked
    ? ` SODAX holds the amount for ${receive.chain.name}, but ${receive.chain.name}'s rate limit, which every user's payouts share, can't be read here: if it is used up, the payout can't be delivered until it refills.`
    : "";
  return `Before their wallet opens, tell the user: they ${what}, paid out on ${receive.chain.name} to ${quote.toAddress}${own}; their wallet on ${chain.name} signs a message to ${HUB_ACCOUNT}, so no token leaves the wallet and it shows no amount.${health}${unchecked}`;
}

const NEAR_DECIMALS = 24;

/** A NEAR register step's storage deposit, which the user's wallet pays with it: its yoctoNEAR in NEAR. */
function storageDepositOf(step: Step): { amount: string; symbol: string; chain: string } | undefined {
  if (step.kind !== "register" || !("chainType" in step)) return undefined;
  const deposit = (step.tx as { params?: { deposit?: unknown } } | undefined)?.params?.deposit;
  if (typeof deposit !== "string" || !/^\d+$/.test(deposit)) return undefined;
  return { amount: formatUnits(BigInt(deposit), NEAR_DECIMALS), symbol: "NEAR", chain: step.chainKey };
}

/**
 * A ready action is shown to the user, signed in order, and tracked from the moment its last step is broadcast. A
 * withdraw or a borrow that lowers the health factor to under the warn line says so before the wallet opens.
 */
export function prepareDecision(quote: MmQuote): Decision {
  const { action, chain, send, receive, lowHealthFactor } = quote;
  const [first] = quote.steps;
  const allowance = approveOf(quote);
  const ownAddress = paysOwnAddressElsewhere(quote);
  const storageDeposit = storageDepositOf(first);
  const deposit = storageDeposit
    ? `of ${storageDeposit.amount} NEAR from the user's wallet`
    : "(params.deposit, in yoctoNEAR)";
  const register =
    first.kind === "register" && receive
      ? ` The first registers the recipient's storage for ${receive.symbol} on NEAR: a one-time deposit ${deposit}.`
      : "";
  const sendSteps = `${sendStepsText(chain, quote.steps, { one: action, batch: Boolean(quote.batch) })}${register}`;
  const low = lowHealthFactor
    ? ` That is under ${HEALTH_FACTOR_WARN}, where liquidation gets closer as prices move: make sure the user wants it before their wallet opens; a smaller amount leaves it higher.`
    : "";
  const nextStep = [
    `${showText(quote)}${low}`,
    sendSteps,
    `Send before ${quote.expiresAt}; past it, prepare again${allowance ? " (an approve already mined still counts)" : ""}.`,
    `Right after the ${action} step is broadcast, call ${TRACK} with the actionId and its hash${allowance ? ", not the approve's" : ""}, even past expiresAt: it hands the transaction to the SODAX relay where one carries it.`,
  ].join(" ");
  const summary: ConfirmSummary = {
    kind: "moneyMarket",
    action,
    actionId: quote.actionId,
    expiresAt: quote.expiresAt,
    ...(send && { send: legOf(send) }),
    ...(receive && { receive: legOf(receive) }),
    ...(quote.debt && { debt: legOf(quote.debt) }),
    ...(storageDeposit && { storageDeposit }),
    ...(quote.toAddress && { recipient: quote.toAddress }),
    ...(quote.position && { position: { chain: quote.position.chain.key, address: quote.position.address } }),
    ...(quote.healthFactor && { healthFactor: quote.healthFactor }),
    ...(quote.partnerFee && receive && { partnerFee: { amount: quote.partnerFee.amount, symbol: receive.symbol } }),
    ...approveField(allowance),
    warnings: [
      ...(lowHealthFactor ? (["low_health_factor"] as const) : []),
      ...(ownAddress ? (["own_address_other_chain"] as const) : []),
      ...(quote.max ? (["max_as_read"] as const) : []),
    ],
  };
  return walletSend(nextStep, { ...quote, chain: chain.key }, summary, "moneyMarket", quote.actionId);
}

// ── Track ───────────────────────────────────────────────────────────────

/**
 * The hub ran the transaction without the pool's event of its amount: none, or another amount. Nothing is refunded
 * here as an intent's funds are: what the pool didn't take of a supply or a repay stays in the user's hub wallet until
 * SODAX moves it; what a borrow or a withdraw moved, if anything, a person checks.
 */
function poolRefused({ txHash, action, stranded }: MmTrack): Decision {
  const what = action ?? "money market action";
  const sentIn = isInAction(action);
  const where = stranded
    ? `The user's SODAX hub wallet (${stranded.hubWallet}) now holds ${stranded.amount} ${stranded.symbol}, which includes whatever of the ${what} the pool didn't take`
    : `Whatever of the ${what} the pool didn't take sits in the user's SODAX hub wallet, not in their own wallet`;
  const funds = sentIn
    ? `${where}. It doesn't come back by itself, and it isn't lost: SODAX support can recover it`
    : `What it paid out and took from the position, if anything, can't be confirmed from here: a person checks it, and trying again won't change it`;
  return done(
    `The SODAX hub ran this ${what}'s transaction, but it can't be confirmed that the lending pool carried it out for the amount asked. ${funds}. Tell the user to ${helpDesk(txHash)}. The user must not send the ${what} again.`,
    "held",
  );
}

/**
 * What follows a tracked money market action: the states the other products have (`track.ts`), in the action's own
 * name. Its own are the two a pool decides: a supply or a repay ends on the hub, where only the position shows it,
 * and an action the pool can't be confirmed to have done goes to a person. Nothing is cancelled and nothing returns by itself.
 */
export function trackDecision(result: MmTrack): Decision {
  const { action, chain } = result;
  if (result.status === "needs_support" && (result.reason === "held_on_hub" || result.reason === "failed")) {
    return poolRefused(result);
  }
  if (result.status === "delivered" && isInAction(action)) {
    const hub = result.hubTxHash ? ` (hub transaction ${result.hubTxHash})` : "";
    const { position } = result;
    const through = position
      ? `${position.chain.name} and ${position.address}`
      : chain
        ? `${chain.name} and the address that sent it`
        : "the chain and address that sent it";
    const whose = position ? `the position of ${position.address} on ${position.chain.name}` : "the user's position";
    return done(
      action === "supply"
        ? `The supply is complete${hub}: ${whose} now holds it. Tell the user ${POSITION} with ${through} shows it; their wallet's balance won't, as the tokens are in the pool.`
        : `The repay is complete${hub}: the debt of ${whose} is down by it. ${POSITION} with ${through} shows what is still owed and the health factor now.`,
      "succeeded",
    );
  }
  // A payout with no toChain went back to the chain it was signed on.
  return stateDecision(
    { product: "moneyMarket", what: action, tool: TRACK, id: result.actionId },
    { ...result, toChain: result.toChain ?? chain },
  );
}
