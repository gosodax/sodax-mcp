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
import { ActionError } from "../shared/errors.js";
import { ask, pickOr } from "../shared/recovery.js";
import { toChain } from "../shared/resolver.js";
import { formatUnits, rescale } from "../shared/units.js";
import { mmReserves, walletBalance } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { healthFactorAfter, largestSafe, toBase } from "./position.js";
import { type PayoutRoom, isBnUsd, payoutRoom, supplyRoom, tokensOf } from "./reserves.js";
import type { HealthFactors, MmAction, MmOutAction, MmReserve, MmUserSummary } from "./types.js";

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

/** A read that failed bare is the chain's; a refusal the read itself made stands. */
export async function reading<T>(chain: ChainInfo, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ActionError) throw error;
    throw new ActionError("CHAIN_UNAVAILABLE", `Couldn't read ${chain.name} right now.`, {
      details: { chainKey: chain.key },
    });
  }
}

/** Where the reserves an action can use instead are listed. A withdraw or a repay has one reserve: its own. */
const openFor = (action: MmAction) =>
  action === "supply" || action === "borrow"
    ? `sodax_mm_markets with action: "${action}" lists the reserves open for a ${action} now.`
    : undefined;

/** The reserve's state stops the action whatever the amount: another token may do. */
const closed = (reason: MmRefusal, message: string, action: MmAction) => {
  const explain = openFor(action);
  return new ActionError("RESTRICTED_TOKEN", message, {
    ...(explain && { explain }),
    details: { reason, field: "token" },
    recovery: ask("token"),
  });
};

/** More than `most` can't pass: names it, and offers that amount when there is one. With none, `none` says so. */
function tooLarge(
  reason: MmRefusal,
  side: ChainSide,
  most: bigint,
  words: { some: (most: string) => string; none: string; explain?: string },
  more: Record<string, unknown> = {},
): ActionError {
  const left = most > 0n ? most : 0n;
  const maxAmount = formatUnits(left, side.token.decimals);
  const smaller = shown(left, side);
  return new ActionError("AMOUNT_TOO_LARGE", left > 0n ? words.some(smaller) : words.none, {
    ...(words.explain && { explain: words.explain }),
    details: { reason, field: "amount", maxAmount, ...more },
    ...(left > 0n && {
      recovery: pickOr("amount", [{ label: smaller, args: { amount: maxAmount } }], `Do you want ${smaller} instead?`),
    }),
  });
}

/** Too large, at a price that gives no amount worth naming (near zero): refused with none offered. */
const unbounded = (reason: MmRefusal, message: string, more: Record<string, unknown> = {}) =>
  new ActionError("AMOUNT_TOO_LARGE", message, {
    details: { reason, field: "amount", ...more },
    recovery: ask("amount"),
  });

/**
 * The reserve takes `action` of `amount` now: not retired, paused or frozen, borrowing on, under its cap, liquidity
 * enough. A withdraw or a repay still works on a frozen reserve.
 */
export function checkReserve(reserve: MmReserve, action: MmAction, amount: bigint, side: ChainSide): void {
  const { symbol } = side.token;
  if (!reserve.active) {
    throw closed("inactive", `The lending pool retired its ${symbol} reserve: no ${action} runs on it.`, action);
  }
  if (reserve.paused) {
    throw closed(
      "paused",
      `The lending pool's ${symbol} reserve is paused: no ${action} runs until it is resumed.`,
      action,
    );
  }
  const opens = action === "supply" || action === "borrow";
  if (opens && reserve.frozen) {
    throw closed(
      "frozen",
      `The lending pool's ${symbol} reserve is frozen: it takes no new supply or borrow. A withdraw or a repay still works.`,
      action,
    );
  }
  if (action === "borrow" && !reserve.borrowingEnabled) {
    throw closed("borrowing_off", `Borrowing ${symbol} is switched off in the lending pool.`, action);
  }
  const most = (vaultUnits: bigint) => toChainUnits(vaultUnits, reserve, side);
  const asked = toVaultUnits(amount, side, reserve);
  if (action === "supply" && reserve.supplyCap !== null && reserve.totalSupplied + asked > reserve.supplyCap) {
    throw tooLarge("supply_cap", side, most(reserve.supplyCap - reserve.totalSupplied), {
      some: left => `The lending pool's ${symbol} supply cap leaves room for ${left}.`,
      none: `The lending pool's ${symbol} supply cap is reached: it takes no more now.`,
    });
  }
  if (action === "borrow" && reserve.borrowCap !== null && reserve.totalBorrowed + asked > reserve.borrowCap) {
    throw tooLarge("borrow_cap", side, most(reserve.borrowCap - reserve.totalBorrowed), {
      some: left => `The lending pool's ${symbol} borrow cap leaves ${left} to borrow.`,
      none: `The lending pool's ${symbol} borrow cap is reached: it lends no more now.`,
    });
  }
  const liquidity = liquidityFor(reserve, action);
  if ((action === "borrow" || action === "withdraw") && asked > liquidity) {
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

/** What a withdraw or a borrow of the reserve draws on, in its vault token base units. */
const liquidityFor = (reserve: MmReserve, action: MmAction) =>
  action === "withdraw" ? (reserve.withdrawable ?? reserve.availableLiquidity) : reserve.availableLiquidity;

/** A supply or a repay from `side`: the vault takes its chain's token and has room for `amount`. A repay is a deposit too. */
export async function checkSupplyRoom(side: ChainSide, amount: bigint): Promise<void> {
  const { chain, token } = side;
  const { supported, room } = await reading(toChain(HUB_CHAIN_KEY), () => supplyRoom(chain.key, token.address));
  if (!supported) {
    throw new ActionError(
      "RESTRICTED_TOKEN",
      `The SODAX vault takes no ${token.symbol} from ${chain.name} now, so a supply or a repay from there would fail.`,
      {
        explain:
          "sodax_mm_markets with this token and no chain shows each chain it can be supplied from (supply.supported).",
        details: { reason: "vault_unsupported" satisfies MmRefusal, field: "token" },
        recovery: ask("chain", "token"),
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
 * user's: it can be used up between this check and the last hop, which then waits for the refill.
 */
export async function checkPayout(side: ChainSide, amount: bigint): Promise<PayoutRoom> {
  const { chain, token } = side;
  const room = await reading(chain, () => payoutRoom(chain.key, token.address));
  const { held, rateLimit, available } = room;
  if (amount <= available) return room;
  const overHeld = amount > held;
  // A vault that holds too little doesn't refill: the wait is the rate limit's alone.
  const seconds = overHeld ? undefined : refillSec(amount, available, rateLimit);
  const words = overHeld
    ? {
        some: (left: string) =>
          `Only ${left} can be paid out to ${chain.name} now: the SODAX vault holds no more of it.`,
        none: `Nothing can be paid out in ${token.symbol} to ${chain.name} now: the SODAX vault holds none of it.`,
        explain: PAYOUT_ELSEWHERE,
      }
    : {
        some: (left: string) => `${chain.name}'s rate limit, shared by every user, lets ${left} out now.`,
        none: `${chain.name}'s rate limit on ${token.symbol}, shared by every user, lets nothing out now.`,
        explain: [refill(amount, seconds, rateLimit), PAYOUT_ELSEWHERE].filter(Boolean).join(" "),
      };
  const more = seconds === undefined ? {} : { refillSec: seconds };
  throw tooLarge(overHeld ? "payout_held" : "rate_limit", side, available, words, more);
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

/** The wallet holds `amount` of the token on its chain. A failed read is the chain's, never a balance of 0. */
export async function checkBalance(side: ChainSide, address: string, amount: bigint): Promise<void> {
  const { chain, token } = side;
  // `null`: an account that doesn't exist yet holds nothing.
  const balance = (await reading(chain, () => walletBalance(chain.key, address, token))) ?? 0n;
  if (balance >= amount) return;
  throw tooLarge("balance", side, balance, {
    some: held => `The wallet holds ${held} on ${chain.name}, less than the ${shown(amount, side)} asked.`,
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
    explain: "A position belongs to the chain and address it was supplied from.",
  });
}

/**
 * A borrow stays within what the position can still borrow at its loan-to-value, the pool's own figure: the pool
 * refuses more, well before the health factor reaches 1. A reserve with no price is left to the health factor's check.
 */
export function checkBorrowPower(summary: MmUserSummary, reserve: MmReserve, side: ChainSide, amount: bigint): void {
  if (reserve.priceUsd === null || !(reserve.priceUsd > 0)) return;
  const usd = Number(formatUnits(amount, side.token.decimals)) * reserve.priceUsd;
  // The two sides are floats of the same figures: a borrow of exactly what is left passes.
  if (usd <= summary.availableToBorrowUsd * (1 + 1e-9)) return;
  const most = toBase(summary.availableToBorrowUsd / reserve.priceUsd, side.token.decimals);
  if (most === null) throw unbounded("borrow_power", "That is more than the position's collateral lets it borrow.");
  throw tooLarge("borrow_power", side, most, {
    some: left => `The position's collateral lets it borrow ${left} more.`,
    none: "The position has no collateral left to borrow against.",
    explain: "A borrow draws on what the same chain and address supplied as collateral.",
  });
}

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
 * check: the reserve's state, cap and liquidity, what is supplied, what the collateral lets it borrow, and a health
 * factor of at least `HEALTH_FACTOR_MIN`. The payout chain's own bound (`checkPayout`) depends on the chain paid out
 * to and is left out. `null` where the pool gives no price the maths need, or they give no finite amount.
 */
export function mostOut(summary: MmUserSummary, reserve: MmReserve, action: MmOutAction): bigint | null {
  if (!reserve.active || reserve.paused) return 0n;
  if (action === "borrow" && (reserve.frozen || !reserve.borrowingEnabled)) return 0n;
  let safe: bigint | null;
  try {
    safe = largestSafe(summary, reserve, action, HEALTH_FACTOR_MIN);
  } catch (error) {
    if (error instanceof ActionError) return null;
    throw error;
  }
  if (safe === null) return null;
  const bounds = [safe, liquidityFor(reserve, action)];
  if (action === "borrow") {
    if (reserve.borrowCap !== null) bounds.push(reserve.borrowCap - reserve.totalBorrowed);
    // Priced: the health factor's maths above needed it.
    const power = toBase(summary.availableToBorrowUsd / (reserve.priceUsd ?? 1), reserve.decimals);
    if (power === null) return null;
    bounds.push(power);
  }
  const most = bounds.reduce((least, bound) => (bound < least ? bound : least));
  return most > 0n ? most : 0n;
}

/** What a position can still take out now, per reserve, in vault token base units (`mostOut`). */
export interface PositionMaxima {
  /** By the vault of each reserve the position supplied to, lowercased. */
  withdraw: Map<string, bigint | null>;
  /** Each reserve a borrow can be made from now, and its most: none of 0 or unknown. */
  borrow: { reserve: MmReserve; most: bigint }[];
}

/** `mostOut` for each reserve the position supplied to, and for each reserve these tools act on. */
export async function positionMaxima(summary: MmUserSummary): Promise<PositionMaxima> {
  const reserves = await mmReserves();
  const withdraw = new Map<string, bigint | null>();
  for (const row of summary.rows) {
    const reserve = reserves.find(candidate => sameHex(candidate.vault, row.vault));
    if (reserve && row.supplied > 0n) withdraw.set(row.vault.toLowerCase(), mostOut(summary, reserve, "withdraw"));
  }
  const borrow = reserves.flatMap(reserve => {
    const most = tokensOf(reserve.vault).length > 0 ? mostOut(summary, reserve, "borrow") : null;
    return most ? [{ reserve, most }] : [];
  });
  return { withdraw, borrow };
}
