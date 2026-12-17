/** Failures the swap, bridge and leverage tools return as `{ status: "error", error: { code, message }, nextStep }` with `isError`. */

import type { KeyedToolset } from "../toolsets.js";
import type { Recovery } from "./recovery.js";

export const ACTION_ERROR_CODES = [
  "UNSUPPORTED_CHAIN",
  "UNSUPPORTED_SOURCE",
  "UNKNOWN_TOKEN",
  "UNKNOWN_VAULT",
  "RESTRICTED_TOKEN",
  "INVALID_AMOUNT",
  "INVALID_ADDRESS",
  "INVALID_TX_HASH",
  "AMOUNT_TOO_LOW",
  "AMOUNT_TOO_LARGE",
  "NO_SHARES",
  "DEADLINE_TOO_SHORT",
  "DESTINATION_NOT_READY",
  "SWAP_REJECTED",
  "BRIDGE_REJECTED",
  "MONEY_MARKET_REJECTED",
  "SWAP_MISMATCH",
  "BRIDGE_MISMATCH",
  "PRICE_OFF_MARKET",
  "SECRET_REJECTED",
  "QUOTE_KEY_MISMATCH",
  "API_KEY_REQUIRED",
  "RATE_LIMITED",
  "CHAIN_UNAVAILABLE",
  "UPSTREAM_UNAVAILABLE",
  "INTERNAL",
] as const;

export type ActionErrorCode = (typeof ACTION_ERROR_CODES)[number];

/** Failures that may pass on their own: calling again with the same arguments can work. */
export const RETRYABLE_CODES: readonly ActionErrorCode[] = [
  "RATE_LIMITED",
  "CHAIN_UNAVAILABLE",
  "UPSTREAM_UNAVAILABLE",
  "INTERNAL",
];

/** Failures that point at a bug, or at the swap or bridge service building or pricing wrong: someone should look. */
export const ALERTED_CODES: readonly ActionErrorCode[] = [
  "INTERNAL",
  "SWAP_MISMATCH",
  "BRIDGE_MISMATCH",
  "PRICE_OFF_MARKET",
];

/** Swap failures on SODAX's side, not the caller's: their "Tool call" record is a warning (toolFailure.ts). */
export const SODAX_SIDE_CODES: readonly ActionErrorCode[] = [
  ...ALERTED_CODES,
  "CHAIN_UNAVAILABLE",
  "UPSTREAM_UNAVAILABLE",
];

/** The keyed toolset a transfer belongs to: what a failure is worded for. */
export type Product = KeyedToolset;

/**
 * What a product's sentences call one of its transfers. A vault deposit or withdraw is a swap to or from vault shares,
 * which the leverage-yield API itself calls a vault swap.
 */
export const NOUN: Record<Product, string> = {
  swap: "swap",
  bridge: "bridge",
  leverage: "vault swap",
  moneyMarket: "money market action",
};

/** How a refused source chain names a product's transfers: many of them, and one. */
export const SOURCE_WORDS: Record<Product, { many: string; one: string }> = {
  swap: { many: "Swaps", one: "swap" },
  bridge: { many: "Bridges", one: "bridge" },
  leverage: { many: "Swaps", one: "leverage" },
  moneyMarket: { many: "Money market actions", one: NOUN.moneyMarket },
};

/** The tool a product's sent transfer is tracked with. */
export const TRACK_TOOL = {
  swap: "sodax_swap_submit_and_track",
  bridge: "sodax_bridge_submit_and_track",
  leverage: "sodax_leverage_submit_and_track",
  moneyMarket: "sodax_mm_submit_and_track",
} as const satisfies Record<Product, string>;

/** The argument that names a product's record, as its track tool takes it. */
export const ID_FIELD = {
  swap: "quoteId",
  bridge: "bridgeId",
  leverage: "quoteId",
  moneyMarket: "actionId",
} as const satisfies Record<Product, "quoteId" | "bridgeId" | "actionId">;

/**
 * The SODAX service that runs a product's transfers: a vault deposit or withdraw is a swap to it. No backend service
 * takes a money market action: the relay alone carries it.
 */
export const SERVICE: Record<Product, "swap" | "bridge" | "relay"> = {
  swap: "swap",
  bridge: "bridge",
  leverage: "swap",
  moneyMarket: "relay",
};

/** The code a refusal of a product's transfer takes: that of the service that runs it. */
export const REJECTED: Record<Product, ActionErrorCode> = {
  swap: "SWAP_REJECTED",
  bridge: "BRIDGE_REJECTED",
  leverage: "SWAP_REJECTED",
  moneyMarket: "MONEY_MARKET_REJECTED",
};

/** A value the user can pick to fix a failure: what it's called, and the arguments it sets. */
export interface ErrorOption {
  label: string;
  args: Record<string, string>;
}

export class ActionError extends Error {
  /**
   * What the user should know beyond `message`, in facts: why, and what it takes. Never what to do next: that is the
   * recovery's, said once, where the failure is decided.
   */
  readonly explain?: string;
  readonly details?: Record<string, unknown>;
  /** What can be done about it, where the throw site knows better than its code (`recovery.ts`). */
  readonly recovery?: Recovery;
  /** Calling again with the same arguments can work: its code's default, unless the throw site knows better. */
  readonly retryable: boolean;
  /**
   * A fact, not an input: the swap or bridge transaction named failed on chain, so nothing of it left the wallet.
   * After it, and only after it, a result doesn't say the user must not send it again.
   */
  readonly nothingSent: boolean;

  constructor(
    readonly code: ActionErrorCode,
    message: string,
    options: {
      explain?: string;
      details?: Record<string, unknown>;
      recovery?: Recovery;
      retryable?: boolean;
      nothingSent?: true;
    } = {},
  ) {
    super(message);
    this.name = "ActionError";
    this.explain = options.explain;
    this.details = options.details;
    this.recovery = options.recovery;
    this.retryable = options.retryable ?? RETRYABLE_CODES.includes(code);
    this.nothingSent = options.nothingSent ?? false;
  }
}
