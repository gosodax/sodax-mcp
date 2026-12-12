/**
 * The intent the swap service built must be the one quoted: checked field by field against what this server expects,
 * then against the relay payload the SDK builds for it, which is what the user's hub wallet runs. A swap, a vault
 * deposit and a vault withdraw each work out what they expect; the check is the same.
 */

import { ZERO_ADDRESS_PATTERN, sameHex as same } from "../../../constants.js";
import { createIntentPayload, encodeRecipient, intentChainId, isHubChain } from "../../sodax.js";
import type { BuiltIntent } from "./types.js";

/** Everything the built intent must hold, as the caller worked it out. */
export interface ExpectedIntent {
  /** What the intent takes in: the amount sent less any partner fee. */
  inputAmount: bigint;
  minOutputAmount: bigint;
  deadline: string;
  /** Where the intent starts, and its sender there: the hub and the user's hub wallet for a vault withdraw. */
  srcChainKey: string;
  srcAddress: string;
  dstChainKey: string;
  dstAddress: string;
  /** The tokens as the intent names them (`intentToken`). */
  inputToken: string;
  outputToken: string;
  partnerFee?: { amount: bigint; address: string };
  /** The user's own hub wallet: the intent's creator, and where the relay payload goes. */
  hubWallet: string;
  /**
   * Whether the transaction the wallet signs creates the intent itself (a swap or a deposit from the hub), which is
   * the payload's other form: the calls a spoke's message carries to the hub wallet otherwise.
   */
  createdBySigner: boolean;
}

/** A token as an intent names it: a hub token (native S included) as is, else by its hub asset. */
export const intentToken = (chainKey: string, token: { address: string; hubAsset: string }) =>
  isHubChain(chainKey) ? token.address : token.hubAsset;

/** A value as a 32-byte ABI word (hex, no prefix). */
const word = (value: bigint | string) =>
  (typeof value === "bigint" ? value.toString(16) : value.replace(/^0x/, "")).toLowerCase().padStart(64, "0");

/**
 * Names the first check the built intent fails, or `undefined`. Its JSON must say what was expected (input net of the
 * partner fee, minimum, deadline, chains, tokens, recipient and sender as the SDK encodes them, fee envelope, no
 * partial fill, any solver), be created by the user's own hub wallet, and come with the relay payload the SDK builds.
 */
export function findIntentMismatch(want: ExpectedIntent, { intent, relayData }: BuiltIntent): string | undefined {
  // The fee envelope: `0x01`, the fee and the receiver, or `0x` without a fee.
  const feeData = want.partnerFee ? `0x01${word(want.partnerFee.amount)}${word(want.partnerFee.address)}` : "0x";
  const recipient = encodeRecipient(want.dstChainKey, want.dstAddress);
  const sender = encodeRecipient(want.srcChainKey, want.srcAddress);
  const payload = createIntentPayload(intent, want.createdBySigner);
  const checks: [string, boolean][] = [
    ["inputAmount", intent.inputAmount === want.inputAmount.toString()],
    ["minOutputAmount", intent.minOutputAmount === want.minOutputAmount.toString()],
    ["deadline", intent.deadline === want.deadline],
    ["srcChain", intent.srcChain === intentChainId(want.srcChainKey)],
    ["dstChain", intent.dstChain === intentChainId(want.dstChainKey)],
    ["inputToken", same(intent.inputToken, want.inputToken)],
    ["outputToken", same(intent.outputToken, want.outputToken)],
    ["dstAddress", recipient !== undefined && same(intent.dstAddress, recipient)],
    ["srcAddress", sender !== undefined && same(intent.srcAddress, sender)],
    ["feeData", intent.data.toLowerCase() === feeData],
    ["allowPartialFill", intent.allowPartialFill === false],
    ["solver", ZERO_ADDRESS_PATTERN.test(intent.solver)],
    ["creator", same(intent.creator, want.hubWallet) && same(relayData.address, intent.creator)],
    ["relay payload", payload !== undefined && same(relayData.payload, payload)],
  ];
  return checks.find(([, ok]) => !ok)?.[0];
}
