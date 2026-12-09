/**
 * `sodax_swap_submit_and_track`: where a sent swap is, from the swap service's own record of it. The first call
 * submits the transaction with the intent and relay data kept at prepare; every call reports the service's status
 * (`follow.ts`). Never blocks for long, and a repeat never does harm.
 */

import { logger } from "../logger.js";
import { sourceTxHash } from "../shared/chain.js";
import { ActionError } from "../shared/errors.js";
import { type Followed, type Sent, afterSend, follow, followWaiting, once, ownRow, stuck } from "../shared/follow.js";
import { createdIntentIn } from "../shared/hubTx.js";
import { toChain } from "../shared/resolver.js";
import type { Source } from "../shared/sources/types.js";
import { type FollowState, RETRY_AFTER_SEC, executedOnSend } from "../shared/states.js";
import { intentChainId, intentHash } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { type SwapRecord, sourceOf, swapRecord, swapRecords } from "./records.js";
import { deadlineMs, followedUntil, rowIsOf, swapState } from "./status.js";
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
 * Before the deadline a refusal is of the swap itself, and no relay would help. Relayed once, it isn't again.
 * One deposit per quote is relayed: another sent under it (the swap step signed twice) is a person's, with the
 * operator alerted.
 */
async function refundExpired(
  { record, source, txHash }: Sent<SwapRecord>,
  now: number,
): Promise<FollowState | undefined> {
  if (now < deadlineMs(record)) return undefined;
  if (source.kind === "hub" || record.refundRelayedTx === txHash) return { status: "failed", funds: "returning" };
  if (record.refundRelayedTx !== undefined) return undefined;
  const data = source.adapter.commitsHash ? record.relayData : undefined;
  const relayed = await relaySpokeTx(record.intent.srcChain, txHash, data).catch(error => {
    // Past the swap's send, a key refusal is retried like an outage; a refusal of the relay is the operator's, with
    // the alert submit-tx's refusal raises.
    const failure = afterSend(error, "swap");
    if (failure instanceof ActionError && failure.retryable) throw failure;
    return false;
  });
  if (!relayed) return undefined;
  logger.info(
    { "chain.key": source.chain.key, "quote.id": record.id, "tx.hash": txHash },
    "Relayed an expired swap deposit for refund",
  );
  // Another deposit tracked at the same time may have been recorded first: this one is then a person's too.
  if ((await swapRecords.refundRelayed(record, txHash)).refundRelayedTx !== txHash) return undefined;
  return { status: "failed", funds: "returning" };
}

/** What a swap's own transaction carries on an EVM chain: its relay payload from a spoke, its intent's hash on the hub. */
export const swapMark = (record: SwapRecord, source: Source) =>
  source.kind === "spoke" ? record.relayData.payload : intentHash(record.intent);

/**
 * Whether the hub transaction the row names created this quote's intent. A row says only that the relay ran it: a
 * second deposit under the quote (whose intent the first one created), or one the hub wallet couldn't run, leaves its
 * funds in the user's hub wallet, where cancelling the intent would undo the other deposit's swap and recover nothing.
 */
export async function intentOnHub(record: SwapRecord, row: SubmitTxStatus): Promise<boolean> {
  const hubTx = row.result?.dstIntentTxHash;
  return hubTx !== undefined && createdIntentIn(hubTx, intentHash(record.intent));
}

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
  mark: ({ record, source }) => swapMark(record, source),
  belongs: ({ record }, row) => rowIsOf(record, row),
  async toState(sent, row, now) {
    const state = swapState(sent.record, row, now);
    if (state.status === "failed" && state.funds === "cancel_to_recover" && !(await intentOnHub(sent.record, row))) {
      return stuck("swap", sent, "held_on_hub");
    }
    return arrival(sent.record, state, now);
  },
  waitUntil: followedUntil,
};

/**
 * A filled swap to another chain than the hub: whether the relay has delivered it there, asked of the swap service.
 * Anything but a delivered packet to that chain leaves it on its way, to be asked again while the swap is followed.
 * Where a delivered packet only says the relay sent the transaction, there is nothing to ask.
 */
async function arrival(record: SwapRecord, state: FollowState, now: number): Promise<FollowState> {
  if (state.status !== "delivered" || state.arrival === "confirmed" || !state.fillTxHash) return state;
  if (executedOnSend(record.dstChainKey)) return state;
  const packet = await getSolvedPacket(state.fillTxHash, record.dstChainKey).catch((error: unknown) =>
    // A refusal won't change on asking again: the recipient's balance says whether it arrived.
    error instanceof ActionError && error.code === "SWAP_REJECTED" ? ("refused" as const) : undefined,
  );
  if (packet && packet !== "refused" && String(packet.dstChainId) === intentChainId(record.dstChainKey)) {
    return { ...state, arrival: "confirmed", dstTxHash: packet.dstTxHash };
  }
  return packet !== "refused" && now < followedUntil(record) ? { ...state, retryAfterSec: RETRY_AFTER_SEC } : state;
}

/** The swap service's row for a swap's transaction, once it is shown to be the quote's (`ownRow`). */
export const swapRow = (sent: Sent<SwapRecord>): Promise<SubmitTxStatus | null> => ownRow(SWAP, sent);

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
