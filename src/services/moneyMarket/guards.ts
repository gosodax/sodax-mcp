/**
 * What a prepare checks before it builds, each refusal an `ActionError` with the reason in words and, where a figure
 * gives one, the largest amount that passes. The hub simulation comes after these and only says yes or
 * no, so a reason is worked out here or not at all.
 *
 * Every amount a guard takes or names is in the chain token's base units, as the user gave it; a reserve's and a
 * position's figures, in vault token base units, are brought to it rounded down.
 */

import { HUB_CHAIN_KEY } from "@sodax/types";
import { sameHex } from "../../constants.js";
import { chainRead } from "../shared/chain.js";
import { ActionError } from "../shared/errors.js";
import { ask, pickOr } from "../shared/recovery.js";
import { toChain } from "../shared/resolver.js";
import { formatUnits, rescale } from "../shared/units.js";
import { walletBalance } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { eModeBarring, healthFactorAfter, largestSafe, toBase } from "./position.js";
import { MM_LATEST_SEND_MS } from "./records.js";
import {
  type PayoutRoom,
  capLeft,
  capOffered,
  isBnUsd,
  payoutRoom,
  reserveRoom,
  shutBy,
  supplyRoom,
  tokensOf,
} from "./reserves.js";
import {
  type HealthFactors,
  type MmAction,
  type MmInAction,
  type MmOutAction,
  type MmReserve,
  type MmUserSummary,
  isInAction,
} from "./types.js";

/** Under it after a withdraw or a borrow, the action is refused: the position could be liquidated at once. */
export const HEALTH_FACTOR_MIN = 1;
/** Under it after a withdraw or a borrow, the result asks the user to agree again. */
export const HEALTH_FACTOR_WARN = 1.5;

/** A chain's token an action sends or pays out. */
export interface ChainSide {
  chain: ChainInfo;
  token: { address: string; symbol: string; decimals: number };
}

/** Why a guard refused, as `details.reason`. */
export type MmRefusal =
  | "inactive"
  | "paused"
  | "frozen"
  | "borrowing_off"
  | "supply_cap"
  | "borrow_cap"
  | "liquidity"
  | "vault_unsupported"
  | "vault_room"
  | "payout_held"
  | "rate_limit"
  | "balance"
  | "nothing_supplied"
  | "over_supplied"
  | "no_debt"
  | "over_debt"
  | "borrow_power"
  | "health_factor";

/** A chain token amount in the reserve's vault token base units: what the pool and the health factor count in. */
export const toVaultUnits = (amount: bigint, { token }: ChainSide, reserve: { decimals: number }) =>
  rescale(amount, token.decimals, reserve.decimals);

/** A vault token amount in the chain token's base units, rounded down: never more than the pool's own figure. */
export const toChainUnits = (amount: bigint, reserve: { decimals: number }, { token }: ChainSide) =>
  rescale(amount, reserve.decimals, token.decimals);

const shown = (amount: bigint, { token }: ChainSide) => `${formatUnits(amount, token.decimals)} ${token.symbol}`;

/** Where the reserves an action can use instead are listed. A withdraw or a repay has one reserve: its own. */
const openFor = (action: MmAction) =>
  action === "supply" || action === "borrow"
    ? `sodax_mm_markets with action: "${action}" lists the reserves open for a ${action} now.`
    : undefined;

/** Why the reserve's state shuts an action, in words. */
const SHUT: Record<NonNullable<ReturnType<typeof shutBy>>, (symbol: string, action: MmAction) => string> = {
  inactive: (symbol, action) => `The lending pool retired its ${symbol} reserve: no ${action} runs on it.`,
  paused: (symbol, action) => `The lending pool's ${symbol} reserve is paused: no ${action} runs until it is resumed.`,
  frozen: symbol =>
    `The lending pool's ${symbol} reserve is frozen: it takes no new supply or borrow. A withdraw or a repay still works.`,
  borrowing_off: symbol => `Borrowing ${symbol} is switched off in the lending pool.`,
};

/** The reserve's state stops the action whatever the amount: another token may do. */
const closed = (reason: MmRefusal, message: string, action: MmAction) => {
  const explain = openFor(action);
  return new ActionError("RESTRICTED_TOKEN", message, {
    ...(explain && { explain }),
    details: { reason, field: "token" },
    recovery: ask("token"),
  });
};

/** A refusal as too large that a smaller amount passes: `offered`, the most `details.maxAmount` names. */
class AmountTooLarge extends ActionError {
  constructor(
    readonly offered: bigint,
    message: string,
    options: ConstructorParameters<typeof ActionError>[2],
  ) {
    super("AMOUNT_TOO_LARGE", message, options);
  }
}

/** More than `most` can't pass: names it, and offers that amount when there is one. With none, `none` says so. */
function tooLarge(
  reason: MmRefusal,
  side: ChainSide,
  most: bigint,
  words: { some: (most: string) => string; none: string; explain?: string },
  more: Record<string, unknown> = {},
  /** The `amount` that gives `most`, where they differ: a borrow's partner fee comes out of what is paid out. */
  offer = most,
): ActionError {
  const left = most > 0n ? most : 0n;
  const offered = left > 0n ? offer : 0n;
  const maxAmount = formatUnits(offered, side.token.decimals);
  const smaller = shown(offered, side);
  return new AmountTooLarge(offered, left > 0n ? words.some(shown(left, side)) : words.none, {
    ...(words.explain && { explain: words.explain }),
    details: { reason, field: "amount", maxAmount, ...more },
    ...(left > 0n && {
      recovery: pickOr("amount", [{ label: smaller, args: { amount: maxAmount } }], `Do you want ${smaller} instead?`),
    }),
  });
}

/**
 * Runs the amount's `checks` in order and gives what each returns. A refusal as too large that offers an amount lets
 * the rest run, and the one offering least is thrown, as built: each offers its own bound's most, so only the least
 * passes them all. Any other refusal, one offering none or zero included, is thrown at once: nothing passes.
 */
export async function withinAll<const T extends readonly (() => unknown)[]>(
  checks: T,
): Promise<{ -readonly [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const results: unknown[] = [];
  let tightest: AmountTooLarge | undefined;
  for (const check of checks) {
    try {
      results.push(await check());
    } catch (error) {
      if (!(error instanceof AmountTooLarge) || error.offered <= 0n) throw error;
      if (!tightest || error.offered < tightest.offered) tightest = error;
      results.push(undefined);
    }
  }
  if (tightest) throw tightest;
  return results as { -readonly [K in keyof T]: Awaited<ReturnType<T[K]>> };
}

/** Too large, at a price that gives no amount worth naming (near zero): refused with none offered. */
const unbounded = (reason: MmRefusal, message: string, more: Record<string, unknown> = {}) =>
  new ActionError("AMOUNT_TOO_LARGE", message, {
    details: { reason, field: "amount", ...more },
    recovery: ask("amount"),
  });

/** A cap's refusal, by the action it caps. */
const CAP_WORDS = {
  supply: (symbol: string) => ({
    some: (left: string) => `The lending pool's ${symbol} supply cap leaves room for ${left}.`,
    none: `The lending pool's ${symbol} supply cap is reached: it takes no more now.`,
  }),
  borrow: (symbol: string) => ({
    some: (left: string) => `The lending pool's ${symbol} borrow cap leaves ${left} to borrow.`,
    none: `The lending pool's ${symbol} borrow cap is reached: it lends no more now.`,
  }),
};

/**
 * The reserve takes `action` of `amount` now: not retired, paused or frozen, borrowing on, under its cap, liquidity
 * enough. A withdraw or a repay still works on a frozen reserve. Over either, the least of the two is offered, so
 * the amount offered passes both.
 */
export function checkReserve(reserve: MmReserve, action: MmAction, amount: bigint, side: ChainSide): void {
  const { symbol } = side.token;
  const shut = shutBy(reserve, action);
  if (shut) throw closed(shut, SHUT[shut](symbol, action), action);
  const most = (vaultUnits: bigint) => toChainUnits(vaultUnits, reserve, side);
  const asked = toVaultUnits(amount, side, reserve);
  // The pool weighs a cap against the total with interest to the block: checked against what is left once a build
  // sent at the latest runs, and offered with more interest left, so the offer passes this when prepared again.
  const capped = action === "supply" || action === "borrow" ? action : undefined;
  const room = capped ? capLeft(reserve, capped, MM_LATEST_SEND_MS) : null;
  const liquidity = isInAction(action) ? null : reserve.availableLiquidity;
  if (!(room !== null && asked > room) && !(liquidity !== null && asked > liquidity)) return;
  const offer = capped ? capOffered(reserve, capped) : null;
  if (capped && offer !== null && (liquidity === null || offer <= liquidity)) {
    throw tooLarge(`${capped}_cap`, side, most(offer), CAP_WORDS[capped](symbol));
  }
  if (liquidity !== null) {
    throw tooLarge(
      "liquidity",
      side,
      most(liquidity),
      action === "borrow" && isBnUsd(reserve.vault)
        ? {
            some: left => `bnUSD's mint limit lets ${left} more be borrowed now.`,
            none: "bnUSD's mint limit is reached: none can be borrowed now.",
            explain: "Room comes back as borrowers repay.",
          }
        : {
            some: left => `The lending pool has ${left} left to pay out: the rest is lent.`,
            none: `The lending pool has no ${symbol} left to pay out: all of it is lent.`,
            explain: "More is there once borrowers repay or others supply.",
          },
    );
  }
}

/** A supply or a repay from `side`: the vault takes its chain's token and has room for `amount`. A repay is a deposit too. */
export async function checkSupplyRoom(side: ChainSide, amount: bigint, action: MmInAction = "supply"): Promise<void> {
  const { chain, token } = side;
  const { supported, room } = await chainRead(toChain(HUB_CHAIN_KEY), () => supplyRoom(chain.key, token.address));
  if (!supported) {
    throw new ActionError(
      "RESTRICTED_TOKEN",
      `The SODAX vault takes no ${token.symbol} from ${chain.name} now, so a supply or a repay from there would fail.`,
      {
        explain:
          "sodax_mm_markets with this token and no chain shows each chain it can be supplied from (supply.supported).",
        details: { reason: "vault_unsupported" satisfies MmRefusal, field: "token" },
        // A repay pays the debt of this chain's position: only the token may change.
        recovery: action === "supply" ? ask("chain", "token") : ask("token"),
      },
    );
  }
  if (room !== null && amount > room) {
    throw tooLarge("vault_room", side, room, {
      some: left => `The SODAX vault has room for ${left} more from ${chain.name}.`,
      none: `The SODAX vault's cap for ${token.symbol} from ${chain.name} is reached: it takes no more from there now.`,
      explain: "Each chain has its own cap in the vault: the same token from another chain may still be taken.",
    });
  }
}

/** Where another payout chain is found: the refusal reads only the one asked for. */
const PAYOUT_ELSEWHERE =
  "sodax_mm_markets with this token and no chain shows what each chain can pay out now; toChain picks another.";

/**
 * A withdraw or a borrow paid out to `side`: the vault holds `amount` of its chain's token and the chain's rate limit
 * lets it out now, where it can be read (`rateLimitUnchecked` on the room returned says it wasn't). The bucket is every
 * user's: it can be used up between this check and the last hop, which then can't be delivered until it refills. `amountFor` gives
 * the action's amount that pays a given amount out, where a partner fee comes out of it: what a refusal offers.
 */
export async function checkPayout(
  side: ChainSide,
  amount: bigint,
  read = payoutRoom(side.chain.key, side.token.address),
  amountFor = (paidOut: bigint) => paidOut,
): Promise<PayoutRoom> {
  const { chain, token } = side;
  const room = await read;
  if (room.held === null || amount <= room.available) return room;
  const { held, rateLimit, available } = room;
  const overHeld = amount > held;
  // A vault that holds too little doesn't refill: the wait is the rate limit's alone.
  const seconds = overHeld ? undefined : refillSec(amount, available, rateLimit);
  // Over what the vault holds, the rate limit can still be the tighter bound now: then both are named.
  const why =
    available < held
      ? `${chain.name}'s rate limit, shared by every user, lets no more out, and the SODAX vault holds ${shown(held, side)} of it`
      : "the SODAX vault holds no more of it";
  const words = overHeld
    ? {
        some: (left: string) => `Only ${left} can be paid out to ${chain.name} now: ${why}.`,
        none:
          available < held
            ? `Nothing can be paid out in ${token.symbol} to ${chain.name} now: ${why}.`
            : `Nothing can be paid out in ${token.symbol} to ${chain.name} now: the SODAX vault holds none of it.`,
        explain: PAYOUT_ELSEWHERE,
      }
    : {
        some: (left: string) => `${chain.name}'s rate limit, shared by every user, lets ${left} out now.`,
        none: `${chain.name}'s rate limit on ${token.symbol}, shared by every user, lets nothing out now.`,
        explain: [refill(amount, seconds, rateLimit), PAYOUT_ELSEWHERE].filter(Boolean).join(" "),
      };
  const more = seconds === undefined ? {} : { refillSec: seconds };
  throw tooLarge(overHeld ? "payout_held" : "rate_limit", side, available, words, more, amountFor(available));
}

/** How long until the bucket holds `amount`, where it ever can. */
function refillSec(
  amount: bigint,
  available: bigint,
  rateLimit: { max: bigint; ratePerSecond: bigint } | null,
): number | undefined {
  if (!rateLimit || rateLimit.ratePerSecond <= 0n || amount > rateLimit.max) return undefined;
  const short = amount - available;
  return Number((short + rateLimit.ratePerSecond - 1n) / rateLimit.ratePerSecond);
}

function refill(amount: bigint, seconds: number | undefined, rateLimit: { max: bigint } | null) {
  if (seconds !== undefined) return `It refills: the amount fits in about ${Math.ceil(seconds / 60)} minutes.`;
  return rateLimit && amount > rateLimit.max
    ? "The amount is above the limit's size: it never fits in one payout."
    : "";
}

/**
 * What the wallet holds covers `amount`; `undefined` asks for all it holds, refused only when that is none. Returns
 * the balance read. A failed read is the chain's, never a balance of 0.
 */
export async function checkBalance(side: ChainSide, address: string, amount: bigint | undefined): Promise<bigint> {
  const { chain, token } = side;
  // `null`: an account that doesn't exist yet holds nothing.
  const balance = (await chainRead(chain, () => walletBalance(chain.key, address, token))) ?? 0n;
  if (amount === undefined ? balance > 0n : balance >= amount) return balance;
  throw tooLarge("balance", side, balance, {
    some: held => `The wallet holds ${held} on ${chain.name}, less than the ${shown(amount ?? 0n, side)} asked.`,
    none: `The wallet holds no ${token.symbol} on ${chain.name}.`,
  });
}

/** What the wallet supplied to (`supplied`) or owes (`borrowed`) the reserve, in the chain token's base units. */
export function positionAmount(
  summary: MmUserSummary,
  reserve: MmReserve,
  side: ChainSide,
  what: "supplied" | "borrowed",
): bigint {
  const row = summary.rows.find(candidate => sameHex(candidate.vault, reserve.vault));
  return toChainUnits(row?.[what] ?? 0n, reserve, side);
}

/**
 * A withdraw takes no more than is supplied, and a repay sends no more than the debt: `most` is that figure, from
 * `positionAmount`. With none at all, or less than one base unit of the chain's token, there is nothing to act on.
 */
export function checkWithin(action: "withdraw" | "repay", side: ChainSide, amount: bigint, most: bigint): void {
  if (most > 0n && amount <= most) return;
  const { symbol } = side.token;
  const withdraw = action === "withdraw";
  const reason = withdraw ? (["nothing_supplied", "over_supplied"] as const) : (["no_debt", "over_debt"] as const);
  throw tooLarge(reason[most > 0n ? 1 : 0], side, most, {
    some: left =>
      withdraw
        ? `The position has ${left} supplied: a withdraw takes no more.`
        : `The position owes ${left}: a repay sends no more than the debt.`,
    none: withdraw ? `The position has no ${symbol} supplied to withdraw.` : `The position owes no ${symbol} to repay.`,
    explain:
      "A position belongs to a chain and an address: the same address has another one on each other chain, and sodax_mm_position without a chain finds them.",
  });
}

/**
 * A borrow stays within what the position can still borrow at its loan-to-value, the pool's own figure: the pool
 * refuses more, well before the health factor reaches 1. A reserve with no price is left to the health factor's check.
 */
export function checkBorrowPower(summary: MmUserSummary, reserve: MmReserve, side: ChainSide, amount: bigint): void {
  const barring = eModeBarring(reserve, summary.eModeCategoryId);
  if (barring) {
    throw new ActionError(
      "RESTRICTED_TOKEN",
      `The position is in e-mode (${barring.label}), where the lending pool doesn't lend ${side.token.symbol}.`,
      {
        explain: "In e-mode a position borrows only what its category lends, and these tools don't change e-mode.",
        details: { reason: "borrowing_off" satisfies MmRefusal, field: "token" },
        recovery: ask("token"),
      },
    );
  }
  if (reserve.priceUsd === null) return;
  const usd = Number(formatUnits(amount, side.token.decimals)) * reserve.priceUsd;
  // The two sides are floats of the same figures: a borrow of exactly what is left passes.
  if (usd <= summary.availableToBorrowUsd * (1 + 1e-9)) return;
  const most = borrowPower(summary, reserve, side.token.decimals);
  if (most === null) throw unbounded("borrow_power", "That is more than the position's collateral lets it borrow.");
  throw tooLarge("borrow_power", side, most, {
    some: left => `The position's collateral lets it borrow ${left} more.`,
    none: "The position's collateral lets it borrow nothing more.",
    explain:
      "A borrow draws on the collateral in the position of this chain and address: sodax_mm_supply_prepare adds some, and sodax_mm_position without a chain finds the address's positions on other chains.",
  });
}

/** What the collateral still lets the position borrow of the reserve, in base units of `decimals`; `null` unpriced. */
const borrowPower = (summary: MmUserSummary, reserve: MmReserve, decimals: number) =>
  reserve.priceUsd === null ? null : toBase(summary.availableToBorrowUsd / reserve.priceUsd, decimals);

/**
 * Whether a withdraw or a borrow leaves the health factor (`after`) lower than it is. What it is comes from the same
 * maths as `after`, not the pool's own figure, so an action that changes nothing compares equal: a withdraw of what
 * isn't collateral lowers nothing, whatever the factor.
 */
export function lowersHealthFactor(
  summary: MmUserSummary,
  reserve: MmReserve,
  action: MmOutAction,
  after: number | null,
): after is number {
  if (after === null) return false;
  const now = healthFactorAfter(summary, reserve, { action, amount: 0n });
  return now === null || after < now;
}

/**
 * The health factor before and after `action` of `amount`, at the prices and thresholds read. A withdraw or a borrow
 * that lowers it to under `HEALTH_FACTOR_MIN` is refused with the largest amount that passes.
 */
export function checkHealthFactor(
  summary: MmUserSummary,
  reserve: MmReserve,
  side: ChainSide,
  { action, amount }: { action: Exclude<MmAction, "supply">; amount: bigint },
): HealthFactors {
  const change = { action, amount: toVaultUnits(amount, side, reserve) };
  const healthFactor = { before: summary.healthFactor, after: healthFactorAfter(summary, reserve, change) };
  const { after } = healthFactor;
  if (action === "repay" || !lowersHealthFactor(summary, reserve, action, after) || after >= HEALTH_FACTOR_MIN) {
    return healthFactor;
  }
  const safe = largestSafe(summary, reserve, action, HEALTH_FACTOR_MIN);
  if (safe === null) {
    throw unbounded(
      "health_factor",
      `That would leave the position's health factor under ${HEALTH_FACTOR_MIN}, where it is liquidated.`,
      { healthFactor },
    );
  }
  const most = toChainUnits(safe, reserve, side);
  const verb = action === "borrow" ? "borrowed" : "withdrawn";
  throw tooLarge(
    "health_factor",
    side,
    most,
    {
      some: left =>
        `That would leave the position's health factor under ${HEALTH_FACTOR_MIN}, where it is liquidated: at most ${left} can be ${verb}.`,
      none: `Any ${action} of ${side.token.symbol} would leave the position's health factor under ${HEALTH_FACTOR_MIN}, where it is liquidated.`,
      explain: "Repaying debt or supplying more collateral first raises it.",
    },
    { healthFactor },
  );
}

/**
 * The most a withdraw or a borrow of `reserve` can be now, in its vault token base units, by the bounds the guards
 * check: the reserve's room (`reserveRoom`), what is supplied, what the collateral lets it borrow, and a health factor
 * of at least `floor` (`HEALTH_FACTOR_MIN`, the guards' own, unless a caller asks for more room). The payout chain's
 * own bound (`checkPayout`) depends on the chain paid out to and is left out. Cut to the fewest decimals any of the
 * reserve's tokens has (USDC: 6 on Arbitrum, 18 on BSC), so a prepare takes the figure in each. `null` where the pool
 * gives no price the maths need, or they give no finite amount.
 */
export function mostOut(
  summary: MmUserSummary,
  reserve: MmReserve,
  action: MmOutAction,
  floor = HEALTH_FACTOR_MIN,
): bigint | null {
  const room = reserveRoom(reserve, action);
  if (room === 0n || (action === "borrow" && eModeBarring(reserve, summary.eModeCategoryId))) return 0n;
  const safe = largestSafe(summary, reserve, action, Math.max(floor, HEALTH_FACTOR_MIN));
  const power = action === "borrow" ? borrowPower(summary, reserve, reserve.decimals) : undefined;
  if (safe === null || power === null) return null;
  let most = safe;
  if (room !== null && room < most) most = room;
  if (power !== undefined && power < most) most = power;
  const fewest = Math.min(reserve.decimals, ...tokensOf(reserve.vault).map(({ decimals }) => decimals));
  const unit = 10n ** BigInt(reserve.decimals - fewest);
  return most > 0n ? (most / unit) * unit : 0n;
}
