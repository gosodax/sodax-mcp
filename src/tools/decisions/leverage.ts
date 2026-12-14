/**
 * Each leverage tool result's decision. A vault deposit or withdraw is a swap to or from the vault's shares, so it
 * follows the swap's states and sentences; what is its own is said here: the shares sit in the user's SODAX account
 * (their hub wallet), never in the wallet, a withdraw signs a message that moves no token, and the yield can be
 * negative.
 */

import type { Positions } from "../../services/leverage/position.js";
import type { LeverageQuote, Operation } from "../../services/leverage/prepare.js";
import type { LeverageTrackResult } from "../../services/leverage/track.js";
import type { VaultFacts } from "../../services/leverage/vaults.js";
import { NOUN } from "../../services/shared/errors.js";
import type { CancelResult } from "../../services/shared/intent/cancel.js";
import { isHubChain } from "../../services/sodax.js";
import { type Decision, askAnswer, askOptions, done, ongoing } from "../nextAction.js";
import { approveOf, approveText, readyQuestion, sendsToOwnAddressElsewhere, walletFirst } from "./common.js";
import { cancelDecisionFor, sendDecision, sendStep, usd, usdWarning } from "./intent.js";
import { PRODUCT_TOOLS } from "./products.js";
import { stateDecision } from "./track.js";

const TRACK = PRODUCT_TOOLS.leverage.track;
const QUOTE = "sodax_leverage_quote";
const POSITION = "sodax_leverage_position";
const PREPARE = { deposit: "sodax_leverage_deposit_prepare", withdraw: "sodax_leverage_withdraw_prepare" } as const;

/** What the user calls each: the noun a sentence uses. */
const NOUNS: Record<Operation, string> = { deposit: "deposit", withdraw: "withdrawal" };

const ACCOUNT = "their SODAX account on Sonic (the hub wallet SODAX keeps for that address and chain)";

const percent = (value: number) => `${value.toFixed(2)}%`;

/** Says which of `named` have no USD price: told to show a USD value, an agent would otherwise show $0 or invent one. */
const unpriced = (named: string[]) =>
  named.length === 0
    ? ""
    : ` No USD price now for ${named.join(", ")}: show ${named.length === 1 ? "it" : "them"} in the asset only, never as $0.`;

// ── Reads ───────────────────────────────────────────────────────────────

/** `unread` names the vaults whose read failed: the list goes without them, and says so. */
export function vaultsDecision(vaults: VaultFacts[], unread: string[] = []): Decision {
  const missed =
    unread.length > 0 ? ` ${unread.join(", ")} couldn't be read right now: say so, and that a later try may.` : "";
  if (vaults.length === 0) return done(`There is no leverage vault to show right now: tell the user.${missed}`);
  return done(
    `Show the user the vaults: each one's net yield a year (netAprPercent: what it earns less what it pays to borrow, which can be negative), its parts, its exposure (how much of the asset it holds for each 1 deposited, the rest borrowed) and what it holds in all.${unpriced(vaults.filter(vault => vault.totalAssets.usd === null).map(vault => `what ${vault.name} holds`))} A deposit swaps a token into a vault's shares; ${QUOTE} prices one.${missed}`,
  );
}

export function positionDecision({ rows, chainsRead }: Positions): Decision {
  const where = chainsRead.length === 1 ? chainsRead[0].name : `${chainsRead.length} chains`;
  if (rows.length === 0) {
    return done(
      `This address holds no vault shares through ${where}. Shares never show in a wallet: they sit in the SODAX account of the chain and address that deposited them.`,
    );
  }
  return done(
    `Show the user what they hold: each row's shares, what they redeem for now in the vault's asset, and its USD value. That is the value now, not what was earned. Each row's chain is the one they were deposited from, and the only one a withdraw of them can be signed on (${PREPARE.withdraw}'s fromChain, with the same address).${unpriced(rows.filter(row => row.usd === null).map(row => `${row.vault} through ${row.chain.name}`))}`,
  );
}

// ── Quotes ──────────────────────────────────────────────────────────────

/** The question a price ends with: a negative yield is said in it, never as an answer of its own. */
function goAhead(quote: LeverageQuote): string {
  const apr = quote.vault.netAprPercent;
  return quote.operation === "deposit" && apr !== null && apr < 0
    ? `Do you want to go ahead, though ${quote.vault.name}'s net yield is ${percent(apr)} a year now, below zero?`
    : "Do you want to go ahead?";
}

// A deposit this large a part of the vault may not come out in one withdraw: live, 7% of a vault routed out, 40% didn't.
const LARGE_PART = 0.2;

/** What a deposit's user hears before agreeing to it, priced and again ready: the borrowing, the yield now, and a hard exit. */
function caveats({ operation, vault, usdValue }: LeverageQuote): string {
  if (operation !== "deposit") return "";
  const total = Number(vault.totalAssetsUsd);
  const part = usdValue !== null && total > 0 ? Number(usdValue) / total : 0;
  return [
    ` The vault is leveraged: it holds more ${vault.asset} than is deposited, the rest borrowed.`,
    vault.netAprPercent === null ? "" : ` The vault's net yield is ${percent(vault.netAprPercent)} a year now.`,
    part < LARGE_PART
      ? ""
      : ` This deposit is about ${Math.round(part * 100)}% of all the vault holds (${usd(total)}): a withdraw that large may find no route, so taking it out may need several smaller withdraws.`,
  ].join("");
}

const sells = ({ operation, from, to, vault }: LeverageQuote) =>
  operation === "deposit"
    ? `deposit ${from.amount} ${from.symbol} on ${from.chain.name} into ${vault.name} and receive about ${to.expectedAmount} ${vault.name} shares`
    : `sell ${from.amount} ${vault.name} shares held through their ${from.chain.name} account for about ${to.expectedAmount} ${to.symbol} on ${to.chain.name}`;

/** The arguments that prepare this quote, as its result names them. */
function prepareArgs(quote: LeverageQuote & { status: "price" }): Record<string, string> {
  const common = { vault: quote.vault.name, fromChain: quote.from.chain.key };
  const addresses = {
    ...(quote.fromAddress && { fromAddress: quote.fromAddress }),
    ...(quote.toAddress && { toAddress: quote.toAddress }),
  };
  return quote.operation === "deposit"
    ? { ...common, fromToken: quote.from.address, amount: quote.from.amount, ...addresses }
    : { ...common, amount: quote.from.amount, toChain: quote.to.chain.key, toToken: quote.to.address, ...addresses };
}

function priceDecision(quote: LeverageQuote & { status: "price" }): Decision {
  const { operation, from, to } = quote;
  const prepare = PREPARE[operation];
  const call = { tool: prepare, args: prepareArgs(quote) };
  const held = operation === "deposit" ? ` The shares go to ${ACCOUNT}, not to their wallet.` : "";
  const needs = quote.prepareNeeds.length > 0 ? ` plus ${quote.prepareNeeds.join(" and ")}` : "";
  const nextStep = `Show the user they would ${sells(quote)}.${held}${caveats(quote)}${usdWarning(quote, NOUNS[operation])} Once the user is ready to sign, call ${prepare} with these arguments${needs}. ${walletFirst(from.chain.name)}`;
  if (quote.prepareNeeds.length === 0) {
    return ongoing(nextStep, askOptions(goAhead(quote), [{ label: `Prepare the ${NOUNS[operation]}`, call }]));
  }
  const question = readyQuestion(quote.prepareNeeds, from.chain.name, to.chain.name, goAhead(quote));
  return ongoing(nextStep, askAnswer(question, quote.prepareNeeds, call));
}

function readyDecision(quote: LeverageQuote & { status: "ready" }): Decision {
  const { operation, from, to, vault, partnerFee } = quote;
  const what = NOUNS[operation];
  const allowance = approveOf(quote);
  const fee = partnerFee ? `, including a ${partnerFee.amount} ${partnerFee.symbol} partner fee,` : "";
  const ownAddress = operation === "withdraw" && sendsToOwnAddressElsewhere(quote);
  const show =
    operation === "deposit"
      ? `Show the user they deposit ${from.amount} ${from.symbol} on ${from.chain.name}${fee} into ${vault.name} and receive about ${to.expectedAmount} shares (at least ${to.minimumAmount}), held in ${ACCOUNT} at ${quote.toAddress}, not in their wallet.${allowance ? approveText(allowance) : ""}`
      : `Before their wallet opens, tell the user: they sell ${from.amount} ${vault.name} shares from ${ACCOUNT} for at least ${to.minimumAmount} ${to.symbol} on ${to.chain.name}, sent to ${quote.toAddress}${ownAddress ? ` (their own address: make sure they control it on ${to.chain.name})` : ""}; their wallet signs a message to that account, so no token leaves the wallet and it shows no amount.`;
  const nextStep = [
    `${show}${caveats(quote)} The quote expires at ${quote.expiresAt}.${usdWarning(quote, what)}`,
    operation === "deposit" ? "Balances aren't checked here; sodax_get_balance reads them." : "",
    sendStep(quote, what),
    `Right after it is broadcast, call ${TRACK} with the quoteId and its hash, even past the expiry: it submits the ${what}${operation === "deposit" && !isHubChain(from.chain.key) ? ", or starts its refund" : ""}.`,
  ]
    .filter(Boolean)
    .join(" ");
  return sendDecision(nextStep, quote, {
    kind: { kind: "leverage", operation, vault: vault.name },
    track: TRACK,
    ownAddress,
  });
}

/** A price asks whether to go ahead; a ready quote is shown, signed and tracked as a swap's is. */
export const quoteDecision = (quote: LeverageQuote): Decision =>
  quote.status === "price" ? priceDecision(quote) : readyDecision(quote);

// ── Tracking and cancelling ─────────────────────────────────────────────

/** A result that lost its record says neither: it is then the vault swap the product is called. */
const nounOf = (operation?: Operation) => (operation ? NOUNS[operation] : NOUN.leverage);

/** A withdrawal's shares go back to the account that held them, whether refunded or cancelled. */
const WITHDRAWAL_RETURNS_TO = "the user's SODAX account, as the vault shares it held";
const WITHDRAWAL = { returnsTo: WITHDRAWAL_RETURNS_TO, readBack: POSITION } as const;

export function trackDecision(result: LeverageTrackResult): Decision {
  const words = {
    product: "leverage",
    what: nounOf(result.operation),
    tool: TRACK,
    id: result.quoteId,
    ...(result.operation === "withdraw" && { returnsTo: WITHDRAWAL.returnsTo }),
    ...(result.cancellable === false && { cancellable: false }),
  } as const;
  const decision = stateDecision(words, result);
  const { held } = result;
  if (!held) return decision;
  const usd = held.usd ? ` (about $${held.usd})` : " (no USD price for it now: show it in the asset only, never as $0)";
  return {
    ...decision,
    nextStep: `${decision.nextStep} The user's SODAX account on Sonic now holds ${held.shares} ${held.vault} through ${held.chain.name}, worth ${held.asset.amount} ${held.asset.symbol}${usd}; ${POSITION} shows it any time, as the wallet won't.`,
  };
}

export const cancelDecision = (result: CancelResult): Decision =>
  cancelDecisionFor(
    { product: "leverage", what: nounOf(result.operation), ...(result.operation === "withdraw" && WITHDRAWAL) },
    result,
  );
