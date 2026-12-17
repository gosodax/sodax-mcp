/**
 * The calldata an EVM spoke's `connection` takes for a message to the hub, decoded: what the cancel built for a
 * wallet is checked against before anyone signs it (`sources/evm.ts`).
 *
 * A small decoder instead of a library: the layout is fixed, and anything off is refused.
 */

import { HUB_CHAIN_KEY, getIntentRelayChainId } from "@sodax/types";

/** The selector of `connection.sendMessage(uint256 dstChainId, bytes dstAddress, bytes payload)`. */
const SEND_MESSAGE_SELECTOR = "0x6ea9cec9";
/** The hub's relay id: every message to the hub goes there. */
export const HUB_RELAY_ID = BigInt(getIntentRelayChainId(HUB_CHAIN_KEY));
/** The hub's chain id, as the relay names it. */
export const HUB_ID = HUB_RELAY_ID.toString();

/** `sendMessage(dstChainId, dstAddress, payload)` calldata, decoded; `undefined` for anything else. */
export function decodeSendMessage(
  data: string,
): { dstChainId: bigint; dstAddress: string; payload: string } | undefined {
  if (!data.toLowerCase().startsWith(SEND_MESSAGE_SELECTOR)) return undefined;
  const args = new AbiReader(data.slice(SEND_MESSAGE_SELECTOR.length));
  const dstChainId = args.word(0);
  const dstAddress = args.bytes(1);
  const payload = args.bytes(2);
  if (dstChainId === undefined || dstAddress === undefined || payload === undefined) return undefined;
  return { dstChainId, dstAddress, payload };
}

/** Reads ABI head words and dynamic `bytes` from hex (no `0x`); anything out of bounds is `undefined`. */
class AbiReader {
  private readonly hex: string;

  constructor(hex: string) {
    this.hex = /^(?:[0-9a-fA-F]{64})*$/.test(hex) ? hex.toLowerCase() : "";
  }

  word(index: number): bigint | undefined {
    const text = this.hex.slice(index * 64, (index + 1) * 64);
    return text.length === 64 ? BigInt(`0x${text}`) : undefined;
  }

  bytes(headIndex: number): string | undefined {
    const offset = this.word(headIndex);
    if (offset === undefined || offset % 32n !== 0n || offset * 2n >= BigInt(this.hex.length)) return undefined;
    const start = Number(offset) * 2;
    const length = this.word(start / 64);
    if (length === undefined || BigInt(start + 64) + length * 2n > BigInt(this.hex.length)) return undefined;
    return `0x${this.hex.slice(start + 64, start + 64 + Number(length) * 2)}`;
  }
}
