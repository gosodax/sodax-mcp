/**
 * What a swap quote and a vault quote decide the same way: the defaults a prepare takes, the minimum the intent lets a
 * solver deliver, an amount too small to quote, a deadline too short to send by, and an output priced far below its
 * input.
 */

import { logger } from "../../logger.js";
import { ActionError } from "../errors.js";
import { ask, callAgain, pickOr } from "../recovery.js";
import { formatUnits } from "../units.js";

export const DEFAULT_DEADLINE_MINUTES = 15;
export const DEFAULT_SLIPPAGE_BPS = 100;

// The least share of the input's market value (net of the partner fee) a quote's output may be worth.
const MIN_MARKET_SHARE = 0.9;
// The swap service doesn't say how much it needs; swaps worth this much in USD are usually quoted.
const USUAL_MIN_USD = 1.5;

/** The least the intent lets a solver deliver: the quoted amount less the slippage. */
export const minimumOf = (quoted: bigint, slippageBps: number) => (quoted * BigInt(10_000 - slippageBps)) / 10_000n;

/** What a suggestion of another amount goes by, beside the amount itself. */
export interface SuggestOptions {
  /** What the user does with the amount: swap, deposit, withdraw. */
  verb?: string;
  /** What the sender holds of the token, when read: no suggestion names more. */
  held?: bigint;
  /** Arguments the suggested amount's pick sets with it: the unit it is counted in, say. */
  pickArgs?: Record<string, string>;
}

/**
 * AMOUNT_TOO_LOW names an amount of the token worth about USUAL_MIN_USD, offered to the user as the one choice, so
 * the agent asks once instead of guessing. Unpriced, or already worth that much, it stays the plain ask for an amount.
 * With `held` it never names more: all of it is the most it offers, and all of it worth less than the usual least ends
 * the flow. All of it asked for and unpriced, nothing says why it is too little: the same call is retried, which a
 * price once read answers either way (an ask for an amount would loop, any larger one being more than held).
 */
export function suggestAmount(
  error: ActionError,
  token: { decimals: number; symbol: string },
  amount: bigint,
  usd: number | null,
  { verb = "swap", held, pickArgs }: SuggestOptions = {},
): ActionError {
  const all = formatUnits(held ?? 0n, token.decimals);
  if (usd === null || usd <= 0) {
    if (held === undefined || amount < held) return error;
    return new ActionError("AMOUNT_TOO_LOW", error.message, {
      explain: `All ${all} ${token.symbol} held quotes too little now, and with no USD price for it yet, nothing says whether it is worth too little to ${verb}.`,
      details: { held: all, symbol: token.symbol },
      retryable: true,
      recovery: { kind: "retry" },
    });
  }
  if (usd >= USUAL_MIN_USD) return error;
  const base = BigInt(Math.ceil((USUAL_MIN_USD / usd) * Number(amount)));
  const usual = `The swap service usually quotes swaps worth about $${USUAL_MIN_USD} or more`;
  if (held !== undefined && held < base) {
    return new ActionError("AMOUNT_TOO_LOW", error.message, {
      explain: `${usual}, and all ${all} ${token.symbol} held is worth less: too little to ${verb} on its own.`,
      details: { held: all, symbol: token.symbol },
    });
  }
  // Up to three significant digits, so the agent quotes a round figure.
  const step = 10n ** BigInt(Math.max(base.toString().length - 3, 0));
  const rounded = ((base + step - 1n) / step) * step;
  const suggestedAmount = formatUnits(held !== undefined && rounded > held ? held : rounded, token.decimals);
  const label = `${suggestedAmount} ${token.symbol}`;
  return new ActionError("AMOUNT_TOO_LOW", error.message, {
    explain: `${usual}: ${label} is about that.`,
    details: { suggestedAmount, symbol: token.symbol },
    recovery: pickOr(
      "amount",
      [{ label, args: { amount: suggestedAmount, ...pickArgs } }],
      `Do you want to ${verb} ${label} instead?`,
    ),
  });
}

/** A minimum (or, for a price, an amount) of zero: the amount is too small to quote. */
export function zeroOutput(prepared: boolean): ActionError {
  const what = prepared ? "the minimum received" : "the amount received";
  return new ActionError("AMOUNT_TOO_LOW", `The amount is too small: ${what} would be zero.`, {
    recovery: ask("amount"),
  });
}

/**
 * A deadline too short to send by: once more at the default if the user asked for less (which this can't return
 * twice), else the builds are what's slow, and a retry won't help.
 */
export function tooShort(error: unknown, deadlineMinutes: number | undefined): unknown {
  if (!(error instanceof ActionError) || error.code !== "DEADLINE_TOO_SHORT") return error;
  if (deadlineMinutes !== undefined && deadlineMinutes < DEFAULT_DEADLINE_MINUTES) {
    return new ActionError(error.code, error.message, {
      details: error.details,
      recovery: callAgain({ set: { deadlineMinutes: DEFAULT_DEADLINE_MINUTES } }),
    });
  }
  return new ActionError(error.code, error.message, {
    explain:
      "Preparing took too long to leave time to send it: the swap service is slow right now, and a later try may pass.",
    details: error.details,
    recovery: { kind: "end" },
  });
}

/**
 * Refuses an output worth far less than the input (net of the partner fee), where both have a USD price. The solver's
 * amount passes through the swap service unchecked: this is the one check of it. `log` names the pair for the record,
 * `verb` what the user was doing.
 */
export function checkMarket(
  { usdIn, usdOut, feeBps = 0 }: { usdIn: number | null; usdOut: number | null; feeBps?: number },
  log: { "chain.key": string; "dst_chain.key": string; "token.address": string; "dst_token.address": string },
  verb = "swap",
): void {
  const usdNet = usdIn === null ? null : usdIn * (1 - feeBps / 10_000);
  if (usdNet === null || usdOut === null || usdOut >= usdNet * MIN_MARKET_SHARE) return;
  logger.warn(log, `A ${verb} quote is off market`);
  throw new ActionError("PRICE_OFF_MARKET", "The quoted amount is worth far less than the amount sent.", {
    explain: `So the ${verb} wasn't prepared (error.usdValue sent, error.usdOut received). On a small ${verb}, fixed fees (to Bitcoin, for one) can cost this much: a larger amount may quote fairly, or a later try.`,
    details: { field: "amount", chainKey: log["chain.key"], usdValue: usdIn?.toFixed(2), usdOut: usdOut.toFixed(2) },
    recovery: ask("amount"),
  });
}
