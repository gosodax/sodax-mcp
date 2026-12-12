/**
 * A light look at a sent EVM transaction: it was mined, it succeeded, it logged what its kind of transaction logs, and
 * it carries what its record's own must (`Mark`). Of the other chain families, only one whose adapter reads a sent
 * transaction (`readSent`, Solana's) is read.
 */

import { moneyMarketConfig } from "@sodax/types";
import { sameHex as same } from "../../constants.js";
import { getEvmReceipt, getEvmTxInput } from "../sodax.js";
import { chainRead } from "./chain.js";
import { ActionError, type Product } from "./errors.js";
import { carries } from "./sources/bytes.js";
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

/**
 * What a record's own transaction carries: from a spoke its message's payload; from Sonic, where the transaction is
 * the hub's own, its calldata whole.
 */
export const markOf = (source: Source, payload: string, hubCalldata: string | undefined): Mark =>
  source.kind === "hub" ? { calldata: hubCalldata ?? "" } : payload;

/** A mark's bytes, to look for: never none, which every transaction would carry. */
function bytesOf(hex: string): string {
  const bytes = hex.replace(/^0x/i, "").toLowerCase();
  if (!bytes) {
    throw new ActionError("INTERNAL", "This record has nothing to tell its own transaction by.", { retryable: false });
  }
  return bytes;
}

/** Whether `checkSent` reads a transaction from this source on its chain: an EVM one, or a family with `readSent`. */
export const readsSent = ({ adapter }: Source): boolean => adapter.family === "EVM" || adapter.readSent !== undefined;

/**
 * `ok` for a non-EVM family whose adapter reads no sent transaction: only the backend checks those. Solana's is read:
 * the relay takes the payload beside its transaction, unchecked. `mark` is what the record's own transaction carries:
 * a deposit's relay payload or a cancel's call in its `Message`, an intent's hash in the intents contract's log, a hub
 * bridge's build in its calldata. Nothing is decoded: those bytes sit there as they are.
 */
export async function checkSent(source: Source, txHash: string, kind: Product | "cancel", mark: Mark): Promise<SentTx> {
  if (source.adapter.family !== "EVM") {
    const { readSent } = source.adapter;
    // A spoke's mark is its payload; only the hub's is calldata, and the hub is EVM.
    if (!readSent || typeof mark !== "string") return "ok";
    const payload = bytesOf(mark);
    return chainRead(source.chain, () => readSent(txHash, payload));
  }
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
  /** Whether a log of that topic (any, unnamed) from that emitter is there, and whether one of them carries the mark. */
  const logged = (topic: string | undefined, emitter?: string): SentTx => {
    const logs = receipt.logs.filter(
      log =>
        (topic === undefined || same(log.topics[0] ?? "", topic)) &&
        (emitter === undefined || same(log.address, emitter)),
    );
    if (logs.length === 0) return "no_log";
    const own = !inLog || logs.some(log => carries(log.data, inLog));
    // A cancel is relayed as a transaction, every message in it; a deposit is followed by its first packet only. Only
    // a named event counts transfers: the lending pool logs several events for one action.
    return !own ? "other" : logs.length > 1 && topic !== undefined && kind !== "cancel" ? "multiple" : "ok";
  };
  // A spoke sends everything to the hub through its connection: a deposit and a cancel alike. On the hub a swap or a
  // vault swap creates its intent and a cancel cancels it there; a bridge sends the tokens on through the hub's
  // connection, which the SDK's config doesn't name, so any `Message` counts, and the build it sends is in its calldata;
  // a money market action is the lending pool's, which logs every one, and the build is in its calldata too.
  const sent =
    source.kind === "spoke"
      ? logged(MESSAGE_TOPIC, source.connection)
      : kind === "bridge"
        ? logged(MESSAGE_TOPIC)
        : kind === "moneyMarket"
          ? logged(undefined, moneyMarketConfig.lendingPool)
          : logged(kind === "cancel" ? INTENT_CANCELLED_TOPIC : INTENT_CREATED_TOPIC, source.swapContract);
  if ((sent !== "ok" && sent !== "multiple") || input === undefined || inCalldata === undefined) return sent;
  return carries(input, inCalldata) ? sent : "other";
}
