/** Failures the swap and bridge tools return as `{ status: "error", error: { code, message }, nextStep }` with `isError`. */

import type { Recovery } from "./recovery.js";

export const ACTION_ERROR_CODES = [
  "UNSUPPORTED_CHAIN",
  "UNSUPPORTED_SOURCE",
  "UNKNOWN_TOKEN",
  "RESTRICTED_TOKEN",
  "INVALID_AMOUNT",
  "INVALID_ADDRESS",
  "INVALID_TX_HASH",
  "AMOUNT_TOO_LOW",
  "DEADLINE_TOO_SHORT",
  "DESTINATION_NOT_READY",
  "SWAP_REJECTED",
  "BRIDGE_REJECTED",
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

/** Which toolset a failure is worded for: the shared checks serve both. */
export type Product = "swap" | "bridge";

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
