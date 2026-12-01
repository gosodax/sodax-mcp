/**
 * A light look at a sent EVM transaction before it's handed to the backend: it was mined, it succeeded, and it logged
 * what its kind of transaction logs. Enough to refuse an approve's hash or a reverted transaction; whose deposit it is
 * is the backend's to check. Other chain families aren't read here at all.
 */

import { sameHex as same } from "../../constants.js";
import { getEvmReceipt, isTxKnown } from "../sodax.js";
import { chainRead } from "./chain.js";
import type { Source } from "./sources/types.js";

/** keccak256("Message(uint256,bytes,uint256,uint256,bytes,bytes)"): what a `connection` logs for everything it sends. */
export const MESSAGE_TOPIC = "0x0fcc8c448c97c08d0304a9eb321a5ffb209618d28a85dbc8d7a7a592124538ef";
/** keccak256 of the intents contract's `IntentCreated(bytes32,(…intent))`. */
export const INTENT_CREATED_TOPIC = "0x29fecd55cf4a8b6d0aaf6870fbab480f04c3caab050a1af7654278af363cd96f";
/** keccak256("IntentCancelled(bytes32)"). */
export const INTENT_CANCELLED_TOPIC = "0xc08eb64db16a39d2848960af04e3f16fb404d9d436a9f0e9d7d0d4854715c9dc";

export type SentTx =
  | "ok"
  /** Its node has it, not mined yet. */
  | "not_mined"
  /** Its node doesn't know it at all. */
  | "unseen"
  | "reverted"
  /** Mined and succeeded, without the log its kind sends: another transaction's hash, an approve's for one. */
  | "no_log";

/** `ok` for any chain family but EVM: only the backend checks those. */
export async function checkSent(source: Source, txHash: string, kind: "swap" | "bridge" | "cancel"): Promise<SentTx> {
  if (source.adapter.family !== "EVM") return "ok";
  const { key } = source.chain;
  const receipt = await chainRead(source.chain, () => getEvmReceipt(key, txHash));
  if (!receipt) return (await chainRead(source.chain, () => isTxKnown(key, txHash))) ? "not_mined" : "unseen";
  if (receipt.reverted) return "reverted";
  const logged = (topic: string, emitter?: string) =>
    receipt.logs.some(log => same(log.topics[0] ?? "", topic) && (emitter === undefined || same(log.address, emitter)));
  // A spoke sends everything to the hub through its connection: a deposit and a cancel alike.
  if (source.kind === "spoke") return logged(MESSAGE_TOPIC, source.connection) ? "ok" : "no_log";
  // On the hub a swap creates its intent and a cancel cancels it there; a bridge sends the tokens on through the hub's
  // connection, which the SDK's config doesn't name, so any `Message` counts.
  if (kind === "bridge") return logged(MESSAGE_TOPIC) ? "ok" : "no_log";
  return logged(kind === "swap" ? INTENT_CREATED_TOPIC : INTENT_CANCELLED_TOPIC, source.swapContract) ? "ok" : "no_log";
}
