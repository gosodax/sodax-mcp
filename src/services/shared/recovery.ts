/**
 * What can be done about a failure, as its throw site knows it: the intent only, never returned as is. The tool that
 * failed binds it to its own call, checks it against the tools' inputs and where the swap or bridge stands, and says
 * it to the agent as one of the four next actions (`tools/decisions/errors.ts`).
 *
 * A throw site that sets none gets its code's (`DEFAULT_RECOVERY`), which goes by what the code alone guarantees:
 * nothing here reads a failure's details to guess what its throw site meant.
 */

import { GET_A_KEY } from "../../constants.js";
import { type ActionErrorCode, NOUN, type Product } from "./errors.js";

/** An argument the user is asked for: its name, how it's written where that matters, and whether it may stay out. */
export interface AskedField {
  name: string;
  format?: string;
  optional?: true;
}

/** A change to the call that failed: arguments set to these values, and arguments left out. */
export interface CallChange {
  set?: Record<string, string | number>;
  omit?: string[];
}

/** A value the user can pick: what it's called, and the change to the call it makes. */
export interface Choice {
  label: string;
  change: CallChange;
}

/** The canonical arguments of a read of the wallet's balance. */
export interface BalanceRead {
  chain: string;
  address: string;
  token: string;
  for?: "bridge";
}

export type Recovery =
  /** The same call after a while: it may pass. This server says when to stop. */
  | { kind: "retry" }
  /** The user gives these arguments, then the same call with them. */
  | { kind: "ask"; fields: [AskedField, ...AskedField[]] }
  /** The user picks one of these for `field` (each the same call with its change), or is asked `question`. */
  | { kind: "pick"; field: string; choices: [Choice, ...Choice[]]; question?: string }
  /** The user does something outside these tools, then the same call (`resume`), or that's all (`end`). */
  | { kind: "user_acts"; question: string; after: "resume" | "end" }
  /** At once: the same call changed, or a read that says more. */
  | { kind: "call"; target: { tool: "same"; change: CallChange } | { tool: "balance"; args: BalanceRead } }
  /** Nothing more to try: the calls end. */
  | { kind: "end" };

const END: Recovery = { kind: "end" };
const RETRY: Recovery = { kind: "retry" };

/** Ask for these arguments, each by name or with its format. */
export const ask = (first: string | AskedField, ...more: (string | AskedField)[]): Recovery => {
  const named = (field: string | AskedField): AskedField => (typeof field === "string" ? { name: field } : field);
  return { kind: "ask", fields: [named(first), ...more.map(named)] };
};

/** Let the user pick one of `options` for `field`; with none to offer, ask for it. */
export const pickOr = (
  field: string,
  options: { label: string; args: Record<string, string> }[],
  question?: string,
): Recovery => {
  const choices = options.map(({ label, args }): Choice => ({ label, change: { set: args } }));
  const [first, ...more] = choices;
  return first ? { kind: "pick", field, choices: [first, ...more], ...(question && { question }) } : ask(field);
};

/** The same call again at once, changed. */
export const callAgain = (change: CallChange): Recovery => ({ kind: "call", target: { tool: "same", change } });

/** The user acts, then the same call. */
const userActs = (question: string): Recovery => ({ kind: "user_acts", question, after: "resume" });

/**
 * Each code's recovery when its throw site sets none, from what the code alone guarantees. A code whose way on needs
 * an argument its throw site must name (an address, an amount) ends here: the throw site that knows it says so.
 */
export const DEFAULT_RECOVERY: Record<ActionErrorCode, (product: Product) => Recovery> = {
  UNSUPPORTED_CHAIN: () => END,
  UNSUPPORTED_SOURCE: () => END,
  UNKNOWN_TOKEN: () => END,
  UNKNOWN_VAULT: () => END,
  RESTRICTED_TOKEN: () => END,
  INVALID_AMOUNT: () => END,
  INVALID_ADDRESS: () => END,
  INVALID_TX_HASH: () => END,
  AMOUNT_TOO_LOW: () => END,
  AMOUNT_TOO_LARGE: () => END,
  NO_SHARES: () => END,
  DEADLINE_TOO_SHORT: () => END,
  DESTINATION_NOT_READY: () =>
    userActs("Can you set the recipient up to receive this token, then tell me once it's done?"),
  SWAP_REJECTED: () => END,
  BRIDGE_REJECTED: () => END,
  MONEY_MARKET_REJECTED: () => END,
  SWAP_MISMATCH: () => END,
  BRIDGE_MISMATCH: () => END,
  PRICE_OFF_MARKET: () => END,
  SECRET_REJECTED: () => END,
  QUOTE_KEY_MISMATCH: product =>
    userActs(`Can you connect with the SODAX API key this ${NOUN[product]} was prepared with, then tell me?`),
  API_KEY_REQUIRED: () =>
    userActs(`Can you connect with a valid SODAX API key, sent as the x-api-key header, then tell me? ${GET_A_KEY}`),
  RATE_LIMITED: () => RETRY,
  CHAIN_UNAVAILABLE: () => RETRY,
  UPSTREAM_UNAVAILABLE: () => RETRY,
  INTERNAL: () => RETRY,
};

/**
 * A failure's recovery: its throw site's, else its code's. A retry only of what may pass: a failure its throw site
 * says won't pass with the same arguments ends instead.
 */
export function recoveryOf(
  error: { code: ActionErrorCode; recovery?: Recovery; retryable: boolean },
  product: Product,
): Recovery {
  const recovery = error.recovery ?? DEFAULT_RECOVERY[error.code](product);
  return recovery.kind === "retry" && !error.retryable ? END : recovery;
}
