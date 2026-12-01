/**
 * `sodax_swap_submit_and_track`: where a sent swap is, from the swap service's own record of it. The first call
 * submits the transaction with the intent and relay data kept at prepare; every call reports the service's status
 * (`follow.ts`). Never blocks for long, and a repeat never does harm.
 */

import { sameHex as same } from "../../constants.js";
import { logger } from "../logger.js";
import { sourceTxHash } from "../shared/chain.js";
import { ActionError } from "../shared/errors.js";
import { type Followed, type Sent, follow, followWaiting, once } from "../shared/follow.js";
import { toChain } from "../shared/resolver.js";
import { type FollowState, RETRY_AFTER_SEC } from "../shared/states.js";
import { intentChainId, intentHash } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { type SwapRecord, sourceOf, swapRecord, swapRecords } from "./records.js";
import { deadlineMs, followedUntil, swapState } from "./status.js";
import { type SubmitTxStatus, getSolvedPacket, getSubmitTxStatus, relaySpokeTx, submitTx } from "./swapsApi.js";

export interface SwapRef {
  txHash: string;
  quoteId: string;
  chain?: ChainInfo;
  intentHash?: string;
  /** The least the recipient gets, from the quote. */
  minimumReceived?: SwapRecord["minimumReceived"];
  /** Where the swap delivers, from the quote. */
  toChain?: ChainInfo;
}

export type TrackResult = SwapRef & FollowState;

export type TrackInput = { txHash: string; quoteId: string };

/**
 * Past its deadline a deposit the swap service refused is relayed to the hub all the same: the intent that creates
 * there is expired, so the service refunds it. From the hub the intent exists already and is refunded without a relay.
 * Before the deadline a refusal is of the swap itself, and no relay would help.
 */
async function refundExpired(
  { record, source, txHash }: Sent<SwapRecord>,
  now: number,
): Promise<FollowState | undefined> {
  if (now < deadlineMs(record)) return undefined;
  if (source.kind === "hub") return { status: "failed", funds: "returning" };
  const data = source.adapter.commitsHash ? record.relayData : undefined;
  if (!(await relaySpokeTx(record.intent.srcChain, txHash, data))) return undefined;
  logger.info({ "chain.key": source.chain.key, "quote.id": record.id }, "Relayed an expired swap deposit for refund");
  return { status: "failed", funds: "returning" };
}

/** A transaction the swap service followed for another intent than this quote's: the right hash or quoteId is asked for. */
const otherSwap = (chain: string) =>
  new ActionError("INVALID_TX_HASH", `That transaction on ${chain} is another swap's, not this quote's.`, {
    nextStep:
      "Ask the user for the hash of the swap transaction their wallet sent for this quote, and call again with it. If it is the right transaction, it was sent for another quoteId: track it with that one. The user must not send the swap again.",
    details: { field: "txHash", reason: "other_swap" },
  });

const SWAP: Followed<SwapRecord, SubmitTxStatus> = {
  product: "swap",
  records: swapRecords,
  status: ({ source, txHash }) => getSubmitTxStatus(txHash, source.chain.key),
  async submit({ record, source, txHash }) {
    await submitTx({
      txHash,
      srcChainKey: source.chain.key,
      walletAddress: record.srcAddress,
      intent: record.intent,
      relayData: record.relayData.payload,
    });
    logger.info(
      { "chain.key": source.chain.key, "quote.id": record.id, "tx.hash": txHash },
      "Submitted a swap deposit",
    );
  },
  refused: refundExpired,
  toState({ record, source }, row, now) {
    // The service keys a swap on its transaction alone. One that it followed for another intent is another swap's:
    // an older one from the wallet's history, or this user's for another quote.
    const followed = row.result?.intent_hash;
    if (followed && !same(followed, intentHash(record.intent))) throw otherSwap(source.chain.name);
    return arrival(record, swapState(record, row, now), now);
  },
  waitUntil: followedUntil,
};

/**
 * A filled swap to another chain than the hub: whether the relay has delivered it there, asked of the swap service.
 * Anything but a delivered packet to that chain leaves it on its way, to be asked again while the swap is followed.
 */
async function arrival(record: SwapRecord, state: FollowState, now: number): Promise<FollowState> {
  if (state.status !== "delivered" || state.arrival === "confirmed" || !state.fillTxHash) return state;
  const packet = await getSolvedPacket(state.fillTxHash).catch(() => undefined);
  if (packet && String(packet.dstChainId) === intentChainId(record.dstChainKey)) {
    return { ...state, arrival: "confirmed", dstTxHash: packet.dstTxHash };
  }
  return now < followedUntil(record) ? { ...state, retryAfterSec: RETRY_AFTER_SEC } : state;
}

/** `trackSwap`, repeated every few seconds while the swap waits. */
export const trackSwapWaiting = (input: TrackInput): Promise<TrackResult> => followWaiting(() => trackSwap(input));

export async function trackSwap({ txHash: named, quoteId }: TrackInput): Promise<TrackResult> {
  const record = await swapRecord(quoteId);
  if (!record) return { txHash: named.trim(), quoteId, status: "not_found" };
  const source = sourceOf(record);
  const txHash = sourceTxHash(source, named, "swap");
  const base: SwapRef = {
    txHash,
    quoteId,
    chain: source.chain,
    intentHash: intentHash(record.intent),
    minimumReceived: record.minimumReceived,
    toChain: toChain(record.dstChainKey),
  };
  const state = await once([quoteId, txHash], () => follow(SWAP, { record, source, txHash }));
  return { ...base, ...state };
}
