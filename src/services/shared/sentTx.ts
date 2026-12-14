/**
 * A light look at a sent EVM transaction: it was mined, it succeeded, it logged what its kind of transaction logs, and
 * it carries what its record's own must (`Mark`). Other chain families aren't read here at all.
 */

import { sameHex as same } from "../../constants.js";
import { getEvmReceipt, getEvmTxInput } from "../sodax.js";
import { chainRead } from "./chain.js";
import { ActionError, type Product } from "./errors.js";
import type { Source } from "./sources/types.js";

/** keccak256("Message(uint256,bytes,uint256,uint256,bytes,bytes)"): what a `connection` logs for everything it sends. */
export const MESSAGE_TOPIC = "0x0fcc8c448c97c08d0304a9eb321a5ffb209618d28a85dbc8d7a7a592124538ef";
/** keccak256 of the intents contract's `IntentCreated(bytes32,(…intent))`. */
export const INTENT_CREATED_TOPIC = "0x29fecd55cf4a8b6d0aaf6870fbab480f04c3caab050a1af7654278af363cd96f";
/** keccak256("IntentCancelled(bytes32)"). */
export const INTENT_CANCELLED_TOPIC = "0xc08eb64db16a39d2848960af04e3f16fb404d9d436a9f0e9d7d0d4854715c9dc";
/**
 * keccak256("HookFailed(address,string)"): the hub's asset manager ran a deposit but not the hub wallet's calls after
 * it. The deployed contract's event, not the SDK ABI's `HookFailed(address,bytes)`, which Sonic never logs.
 */
export const HOOK_FAILED_TOPIC = "0xfc062a14be4303d562bf8415af1444dc4bba4de2470abec80b31a0e55255a6d8";

export type SentTx =
  | "ok"
  /** Its node has it, not mined yet. */
  | "not_mined"
  /** Its node doesn't know it at all. */
  | "unseen"
  | "reverted"
  /** Mined and succeeded, without the log its kind sends: another transaction's hash, an approve's for one. */
  | "no_log"
  /** A SODAX transaction of its kind, but not the one named: it doesn't carry what this one's must. */
  | "other"
  /**
   * This record's deposit, in a transaction that sends more than one of its kind (an ERC-4337 bundle, a multicall):
   * the services follow one per transaction, maybe another's. None carrying this record's is `other`.
   */
  | "multiple";

/**
 * Hex a record's own transaction must carry, whole: in its own log's data (a string), or in its calldata, where a
 * smart wallet's call wraps it as it is.
 */
export type Mark = string | { calldata: string };

/** A mark's bytes, to look for: never none, which every transaction would carry. */
function bytesOf(hex: string): string {
  const bytes = hex.replace(/^0x/i, "").toLowerCase();
  if (!bytes) {
    throw new ActionError("INTERNAL", "This record has nothing to tell its own transaction by.", { retryable: false });
  }
  return bytes;
}

/** Whether `hex` holds those bytes, on a byte's boundary. */
export function carries(hex: string, bytes: string): boolean {
  const within = hex.replace(/^0x/i, "").toLowerCase();
  for (let at = within.indexOf(bytes); at !== -1; at = within.indexOf(bytes, at + 1)) {
    if (at % 2 === 0) return true;
  }
  return false;
}

/**
 * `ok` for any chain family but EVM: only the backend checks those. `mark` is what the record's own transaction carries:
 * a deposit's relay payload or a cancel's call in its `Message`, an intent's hash in the intents contract's log, a hub
 * bridge's build in its calldata. Nothing is decoded: those bytes sit there as they are.
 */
export async function checkSent(source: Source, txHash: string, kind: Product | "cancel", mark: Mark): Promise<SentTx> {
  if (source.adapter.family !== "EVM") return "ok";
  const inLog = typeof mark === "string" ? bytesOf(mark) : undefined;
  const inCalldata = typeof mark === "object" ? bytesOf(mark.calldata) : undefined;
  const { key } = source.chain;
  const calldata = () => chainRead(source.chain, () => getEvmTxInput(key, txHash));
  // A mark in the calldata is read first: the same read says whether its node knows the transaction.
  const input = inCalldata === undefined ? undefined : await calldata();
  if (input === null) return "unseen";
  const receipt = await chainRead(source.chain, () => getEvmReceipt(key, txHash));
  if (!receipt) return (input ?? (await calldata())) === null ? "unseen" : "not_mined";
  if (receipt.reverted) return "reverted";
  /** Whether a log of that topic (from that emitter) is there, and whether one of them carries the mark. */
  const logged = (topic: string, emitter?: string): SentTx => {
    const logs = receipt.logs.filter(
      log => same(log.topics[0] ?? "", topic) && (emitter === undefined || same(log.address, emitter)),
    );
    if (logs.length === 0) return "no_log";
    const own = !inLog || logs.some(log => carries(log.data, inLog));
    // A cancel is relayed as a transaction, every message in it; a deposit is followed by its first packet only.
    return !own ? "other" : logs.length > 1 && kind !== "cancel" ? "multiple" : "ok";
  };
  // A spoke sends everything to the hub through its connection: a deposit and a cancel alike. On the hub a swap or a
  // vault swap creates its intent and a cancel cancels it there; a bridge sends the tokens on through the hub's
  // connection, which the SDK's config doesn't name, so any `Message` counts, and the build it sends is in its calldata.
  const sent =
    source.kind === "spoke"
      ? logged(MESSAGE_TOPIC, source.connection)
      : kind === "bridge"
        ? logged(MESSAGE_TOPIC)
        : logged(kind === "cancel" ? INTENT_CANCELLED_TOPIC : INTENT_CREATED_TOPIC, source.swapContract);
  if ((sent !== "ok" && sent !== "multiple") || input === undefined || inCalldata === undefined) return sent;
  return carries(input, inCalldata) ? sent : "other";
}
