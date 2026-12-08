/**
 * Whether the recipient can hold the token: funds sent to a NEAR account without storage
 * for it, or a Stellar account without a trustline, get stuck. Checked through the SDK.
 */

import { spokeChainConfig } from "@sodax/types";
import { HEX_64 } from "../../constants.js";
import { logger } from "../logger.js";
import { recipientReady, walletBalance } from "../sodax.js";
import { ActionError, type Product } from "./errors.js";
import { ask } from "./recovery.js";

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

type Account = Pick<Recipient, "chainKey" | "chainType" | "chainName" | "address">;

async function readOn<T>({ chainKey, chainName }: Account, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    logger.warn({ "dst_chain.key": chainKey }, "Couldn't check the recipient");
    throw new ActionError("UPSTREAM_UNAVAILABLE", `Couldn't check the recipient on ${chainName}.`);
  }
}

// A NEAR implicit account, made for its key by the first transfer to it: 64 hex, or an Ethereum-style one.
const NEAR_IMPLICIT = (address: string) => HEX_64.test(address) || /^0x[0-9a-f]{40}$/.test(address);

/**
 * A NEAR account nobody holds yet is refused: a named one exists only once someone registers the name, who then gets
 * what was sent or credited to it. An implicit one is its key's from the start. Any other chain's passes.
 */
export async function checkAccountExists(account: Account, field = "toAddress"): Promise<void> {
  const { chainKey, chainType, chainName, address } = account;
  if (chainType !== "NEAR" || NEAR_IMPLICIT(address)) return;
  // A native balance read is `null` only for an account that doesn't exist.
  const balance = await readOn(account, () => {
    const native = (spokeChainConfig as Record<string, { nativeToken?: string } | undefined>)[chainKey]?.nativeToken;
    if (!native) throw new Error("no native token");
    return walletBalance(chainKey, address, { address: native });
  });
  if (balance !== null) return;
  throw new ActionError(
    "INVALID_ADDRESS",
    `${address} isn't an account on ${chainName} yet: whoever registers that name would get what is sent or credited to it.`,
    { details: { field }, recovery: ask(field) },
  );
}

/**
 * Whether the recipient can hold the token now, as a value; a NEAR account nobody holds is refused
 * (`checkAccountExists`), and a read that fails is `UPSTREAM_UNAVAILABLE`.
 */
export async function readRecipient(recipient: Recipient): Promise<RecipientCheck | "not_ready"> {
  const { chainType, token, address, amount } = recipient;
  if (chainType !== "NEAR" && chainType !== "STELLAR") return "not_needed";
  // Read together, the account awaited first: a name nobody holds is refused even when the storage read failed.
  const ready = readOn(recipient, () => recipientReady(chainType, token.address, address, amount));
  ready.catch(() => {});
  await checkAccountExists(recipient);
  return (await ready) ? "ok" : "not_ready";
}

export async function checkRecipient(recipient: Recipient): Promise<RecipientCheck> {
  const check = await readRecipient(recipient);
  if (check !== "not_ready") return check;
  const { message, explain } = NOT_READY[recipient.chainType as keyof typeof NOT_READY](recipient.token.symbol);
  throw new ActionError("DESTINATION_NOT_READY", message, { explain });
}
