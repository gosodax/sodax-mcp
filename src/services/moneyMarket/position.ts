/**
 * A wallet's position in the pool, and what an action would make of its health factor. The maths are pure, over the
 * figures already read: nothing here simulates.
 */

import { HUB_CHAIN_KEY } from "@sodax/types";
import { HEX_64, sameHex } from "../../constants.js";
import { ActionError } from "../shared/errors.js";
import { hubWalletOf } from "../shared/intent/prepare.js";
import { ask } from "../shared/recovery.js";
import { checkAddress, resolveChain, toChain } from "../shared/resolver.js";
import { pinnedSourceOf } from "../shared/sources/index.js";
import { formatUnits } from "../shared/units.js";
import { mmUserSummary } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { getMoneyMarketCatalog } from "./catalog.js";
import type { MmAction, MmOutAction, MmPosition, MmReserve, MmUserRow, MmUserSummary } from "./types.js";

/** An action on a reserve as the health factor sees it: `amount` is in the reserve's vault token base units. */
export interface PositionChange {
  action: MmAction;
  amount: bigint;
}

/**
 * The position of `address` on `chain`: its hub wallet's. The same address has a separate position per chain it
 * supplied from, so the chain is never guessed. Any chain the money market lists is read, whether or not an action
 * starts from it here: a position made elsewhere is still the user's.
 */
export async function positionOf(chainQuery: string, given: string): Promise<MmPosition> {
  const chain = resolveChain(getMoneyMarketCatalog(), chainQuery);
  const address = checkAddress(given, chain, "address", "moneyMarket");
  const hubWallet = await hubWalletOf(chain.key, address);
  try {
    return { chain, address, summary: await mmUserSummary(hubWallet) };
  } catch {
    throw new ActionError("CHAIN_UNAVAILABLE", "Couldn't read the position on the SODAX hub right now.", {
      details: { chainKey: HUB_CHAIN_KEY },
    });
  }
}

/** Every position of an address, read on each chain it is an address on; `unread`: chains whose read failed. */
export interface MmPositions {
  address: string;
  /** The chains the address is one on that were read, those holding nothing included. */
  chainsRead: ChainInfo[];
  positions: MmPosition[];
  unread: ChainInfo[];
}

/**
 * The chains `address` is one on, as the money market lists them: an EVM address is one on every EVM chain. An
 * address no action starts from on a chain (a NEAR one spelled as an EVM address) holds nothing there either.
 */
export const addressChains = (address: string): ChainInfo[] =>
  Object.keys(getMoneyMarketCatalog().chains)
    .map(toChain)
    .filter(chain => {
      try {
        checkAddress(address, chain, "address", "moneyMarket");
        pinnedSourceOf(chain.key)?.adapter.checkSender?.(address, "moneyMarket", "address");
        return true;
      } catch {
        return false;
      }
    });

/**
 * `addressChains`, for a read without a chain. A 64-hex value is read nowhere without its chain: a Sui address is
 * spelled so, and so is a private key, which no read may carry. An address no chain takes is `INVALID_ADDRESS`.
 */
function chainsOf(given: string): ChainInfo[] {
  if (HEX_64.test(given.trim())) {
    throw new ActionError("SECRET_REJECTED", "That's a 64-hex value: without a chain it isn't read anywhere.", {
      details: { field: "address" },
      explain:
        'A Sui address is spelled so, and so is a private key. If it is a Sui address, read it with chain "sui"; if it is a key, the user should treat it as exposed and move their funds.',
      recovery: ask("address", "chain"),
    });
  }
  const chains = addressChains(given);
  if (chains.length > 0) return chains;
  throw new ActionError("INVALID_ADDRESS", "That isn't an address on any chain the money market lists.", {
    details: { field: "address" },
    recovery: ask("address"),
  });
}

/**
 * The positions of `given` on every chain it is an address on: the same address has a separate one per chain. Only
 * those that hold something are kept. A chain whose read failed is named in `unread`, never taken as empty.
 */
export async function positionsOf(given: string): Promise<MmPositions> {
  const chains = chainsOf(given);
  const reads = await Promise.allSettled(chains.map(chain => positionOf(chain.key, given)));
  const positions = reads.flatMap(read =>
    read.status === "fulfilled" && shownRows(read.value.summary).length > 0 ? [read.value] : [],
  );
  const unread = chains.filter((_, i) => reads[i]?.status === "rejected");
  // Every position is on the hub: none read is the hub's read failing, not an empty answer.
  if (unread.length === chains.length) {
    throw new ActionError("CHAIN_UNAVAILABLE", "Couldn't read the money market positions on the SODAX hub right now.", {
      details: { chainKey: HUB_CHAIN_KEY },
    });
  }
  const chainsRead = chains.filter((_, i) => reads[i]?.status === "fulfilled");
  return { address: given, chainsRead, positions, unread };
}

/**
 * How far every collateral price can fall, in percent, before the position can be liquidated: with debt's prices as
 * they are, a fall of `x` takes the health factor to `factor × (1 − x)`. Rounded down, as the health factor, so a fall
 * shown is never one past liquidation. `null` with no debt; 0 at or under 1.
 */
export const collateralDropToLiquidation = (factor: number | null): number | null =>
  factor === null ? null : Math.floor(Math.max(1 - 1 / factor, 0) * 10_000) / 100;

/** A health factor as it is shown, to two digits: rounded down, so one shown as 1.00 is never one under 1. */
export const shownHealthFactor = (factor: number): number => Math.floor(factor * 100) / 100;

/** The rows worth showing: a cent or more supplied or borrowed. One with no price is kept: its worth isn't known. */
export function shownRows({ rows }: MmUserSummary): MmUserRow[] {
  const worth = (amount: bigint, usd: number | null) => amount > 0n && (usd === null || usd >= 0.01);
  return rows.filter(row => worth(row.supplied, row.suppliedUsd) || worth(row.borrowed, row.borrowedUsd));
}

/** The reserve's figures for this wallet: its e-mode category's where the reserve is collateral in that category. */
function figuresOf(reserve: MmReserve, eModeCategoryId: number): { threshold: number; collateral: boolean } {
  const eMode = eModeCategoryId === 0 ? undefined : reserve.eModes.find(mode => mode.categoryId === eModeCategoryId);
  return eMode?.collateral
    ? { threshold: eMode.liquidationThresholdBps / 10_000, collateral: true }
    : { threshold: reserve.liquidationThresholdBps / 10_000, collateral: reserve.collateral };
}

/**
 * The e-mode category a wallet in one borrows `reserve` under, or `undefined` where it is in none or the category lets
 * it borrow the reserve. The pool refuses any other borrow while the wallet is in the category.
 */
export function eModeBarring(reserve: MmReserve, eModeCategoryId: number): { label: string } | undefined {
  if (eModeCategoryId === 0) return undefined;
  const eMode = reserve.eModes.find(mode => mode.categoryId === eModeCategoryId);
  return eMode?.borrowable ? undefined : { label: eMode?.label ?? `category ${eModeCategoryId}` };
}

/** What the health factor is made of: collateral at its liquidation threshold, over debt, both in USD. */
interface Parts {
  weighted: number;
  debt: number;
}

const partsOf = (summary: MmUserSummary): Parts => ({
  weighted: summary.collateralUsd * summary.liquidationThreshold,
  debt: summary.debtUsd,
});

// Under this much debt, in USD, the position has none: what float maths leave of a repay in full.
const NO_DEBT_USD = 1e-9;

const ratio = ({ weighted, debt }: Parts): number | null => (debt <= NO_DEBT_USD ? null : Math.max(weighted, 0) / debt);

/** One reserve as a change to it counts: its price, and the threshold its supply weighs in at (0: not at all). */
function reserveIn(summary: MmUserSummary, reserve: MmReserve) {
  const row = summary.rows.find(candidate => sameHex(candidate.vault, reserve.vault));
  const { threshold, collateral } = figuresOf(reserve, summary.eModeCategoryId);
  // The wallet's own switch decides for what it already holds; a first supply is switched on by the pool only where
  // the reserve is collateral.
  const counts = row && row.supplied > 0n ? row.usedAsCollateral : collateral;
  return { row, threshold: counts ? threshold : 0 };
}

const tokensOf = (amount: bigint, decimals: number) => Number(formatUnits(amount, decimals));

/** A price the maths need and the pool doesn't give: the answer would be a guess. */
function priced(reserve: MmReserve): number {
  if (reserve.priceUsd !== null) return reserve.priceUsd;
  throw new ActionError(
    "UPSTREAM_UNAVAILABLE",
    `The lending pool gives no price for ${reserve.symbol} right now, so the health factor can't be worked out.`,
  );
}

function partsAfter(summary: MmUserSummary, reserve: MmReserve, { action, amount }: PositionChange): Parts {
  const parts = partsOf(summary);
  const { threshold } = reserveIn(summary, reserve);
  const debtSide = action === "borrow" || action === "repay";
  // A supply or a withdraw of what doesn't count, or with no debt, leaves the health factor as it is, priced or not.
  if (!debtSide && (threshold === 0 || parts.debt <= NO_DEBT_USD)) return parts;
  const usd = tokensOf(amount, reserve.decimals) * priced(reserve);
  const signed = action === "supply" || action === "borrow" ? usd : -usd;
  return debtSide
    ? { ...parts, debt: Math.max(parts.debt + signed, 0) }
    : { ...parts, weighted: parts.weighted + signed * threshold };
}

/**
 * The health factor once `change` ran on `reserve`, at the prices and thresholds read: the wallet's e-mode figures
 * where the reserve is collateral in its category. `null` when no debt is left.
 */
export function healthFactorAfter(summary: MmUserSummary, reserve: MmReserve, change: PositionChange): number | null {
  return ratio(partsAfter(summary, reserve, change));
}

// The digits after the point a worked-out amount keeps, before it is cut to the token's own.
const AMOUNT_DIGITS = 8;

/** Token units as base units, rounded down. `null`: no finite amount, as a price near zero gives. */
export function toBase(tokens: number, decimals: number): bigint | null {
  if (!(tokens > 0)) return 0n;
  if (!Number.isFinite(tokens)) return null;
  const scaled = tokens * 10 ** AMOUNT_DIGITS;
  // Past what a double counts exactly, the fraction is noise: whole tokens only.
  const [units, digits] =
    scaled < Number.MAX_SAFE_INTEGER ? [BigInt(Math.floor(scaled)), AMOUNT_DIGITS] : [BigInt(Math.floor(tokens)), 0];
  return decimals >= digits ? units * 10n ** BigInt(decimals - digits) : units / 10n ** BigInt(digits - decimals);
}

/**
 * The largest withdraw or borrow of a reserve that leaves the health factor at `floor` or above, in the reserve's
 * vault token base units: 0 when none does. Bounded by what is supplied (a withdraw) only: the pool's liquidity and
 * the chain's share are other guards'. `null` where the maths need a price the pool doesn't give, or give no finite
 * amount (`toBase`).
 */
export function largestSafe(
  summary: MmUserSummary,
  reserve: MmReserve,
  action: MmOutAction,
  floor: number,
): bigint | null {
  const { weighted, debt } = partsOf(summary);
  const { row, threshold } = reserveIn(summary, reserve);
  const supplied = row?.supplied ?? 0n;
  if (action === "withdraw" && (threshold === 0 || debt <= NO_DEBT_USD)) return supplied;
  const price = reserve.priceUsd;
  if (price === null) return null;
  let amount: bigint;
  if (action === "borrow") {
    const most = toBase((weighted / floor - debt) / price, reserve.decimals);
    if (most === null) return null;
    amount = most;
  } else {
    // More than is supplied, however much more, is bounded by what is supplied.
    const most = toBase((weighted - floor * debt) / threshold / price, reserve.decimals);
    amount = most === null || most >= supplied ? supplied : most;
  }
  if (amount <= 0n) return 0n;
  const passes = (value: bigint) => {
    const factor = healthFactorAfter(summary, reserve, { action, amount: value });
    return factor === null || factor >= floor;
  };
  if (passes(amount)) return amount;
  // Float maths can land over the floor: the most that passes its own check, by halves, in steps of the last digit
  // worked out. Above `amount` fails, as more only lowers the factor; 0 when nothing passes.
  const step = 10n ** BigInt(Math.max(reserve.decimals - AMOUNT_DIGITS, 0));
  let [lo, hi] = [0n, amount / step + 1n];
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (passes(mid * step)) lo = mid;
    else hi = mid;
  }
  return lo * step;
}
