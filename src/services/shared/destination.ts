/**
 * Whether the recipient can hold the token: funds sent to a NEAR account without storage
 * for it, or a Stellar account without a trustline, get stuck. Checked through the SDK.
 */

import { logger } from "../logger.js";
import { recipientReady } from "../sodax.js";
import { ActionError, type Product } from "./errors.js";

export type RecipientCheck = "not_needed" | "ok";

export interface Recipient {
  chainKey: string;
  chainType: string;
  chainName: string;
  /** The token received, as the swap catalog lists it. */
  token: { address: string; symbol: string };
  address: string;
  /** Base units the recipient is expected to receive. */
  amount: bigint;
  /** What is being prepared, which the user prepares again once the recipient is ready. */
  product: Product;
}

const NOT_READY = {
  NEAR: (symbol: string) => ({
    message: `The recipient's NEAR account has no storage registered for ${symbol}.`,
    explain: `The recipient must register storage for ${symbol} on NEAR before receiving it.`,
  }),
  STELLAR: (symbol: string) => ({
    message: `The recipient's Stellar account doesn't exist yet, or has no trustline for this much ${symbol}.`,
    explain: `The recipient's Stellar account must exist and add (or raise) a trustline for ${symbol} before receiving it.`,
  }),
};

/** Whether the recipient can hold the token now, as a value; a read that fails is `UPSTREAM_UNAVAILABLE`. */
export async function readRecipient(recipient: Recipient): Promise<RecipientCheck | "not_ready"> {
  const { chainType, chainName, token, address, amount } = recipient;
  if (chainType !== "NEAR" && chainType !== "STELLAR") return "not_needed";
  try {
    return (await recipientReady(chainType, token.address, address, amount)) ? "ok" : "not_ready";
  } catch {
    logger.warn({ "dst_chain.key": recipient.chainKey }, "Couldn't check the recipient");
    throw new ActionError("UPSTREAM_UNAVAILABLE", `Couldn't check the recipient on ${chainName}.`);
  }
}

export async function checkRecipient(recipient: Recipient): Promise<RecipientCheck> {
  const check = await readRecipient(recipient);
  if (check !== "not_ready") return check;
  const { message, explain } = NOT_READY[recipient.chainType as keyof typeof NOT_READY](recipient.token.symbol);
  throw new ActionError("DESTINATION_NOT_READY", message, { explain });
}
