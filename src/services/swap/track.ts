/**
 * `sodax_swap_submit_and_track`: where a sent swap is, from the swap service's own record of it. The first call
 * submits the transaction with the intent and relay data kept at prepare; every call reports the service's status
 * (`follow.ts`). Never blocks for long, and a repeat never does harm.
 */

import { logger } from "../logger.js";
import { callerKeyHash } from "../requestContext.js";
import { sourceTxHash } from "../shared/chain.js";
import { ActionError } from "../shared/errors.js";
import { type Followed, type Sent, follow } from "../shared/follow.js";
import { toChain } from "../shared/resolver.js";
import { pinnedSourceOf } from "../shared/sources/index.js";
import type { Source } from "../shared/sources/types.js";
import { type FollowState, RETRY_AFTER_SEC, isWaiting } from "../shared/states.js";
import { intentChainId, intentHash } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { readWhileWaiting } from "../trackWait.js";
import { type SwapRecord, swapRecords } from "./records.js";
import { SWAP_GRACE_MS, deadlineMs, swapState } from "./status.js";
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

/** The caller's record, or the answer for one that isn't here or isn't theirs. */
export async function swapRecord(quoteId: string): Promise<SwapRecord | undefined> {
  const record = await swapRecords.get(quoteId);
  if (record === "key_mismatch") {
    throw new ActionError("QUOTE_KEY_MISMATCH", "That quote was made with another SODAX API key.");
  }
  return record;
}

/** A quote's source chain, from the SDK's config: its deposit may be on chain whatever the live catalog says now. */
export function sourceOf(record: Pick<SwapRecord, "srcChainKey">): Source {
  const chain = toChain(record.srcChainKey);
  const source = pinnedSourceOf(chain.key);
  if (!source)
    throw new ActionError("INTERNAL", "A kept quote names a chain no swap starts from.", { retryable: false });
  return { ...source, chain };
}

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
  toState: ({ record }, row, now) => swapState(record, row, now),
  waitUntil: record => deadlineMs(record) + SWAP_GRACE_MS,
};

/**
 * A filled swap to another chain than the hub: whether the relay has delivered it there, asked of the swap service.
 * Anything but a delivered packet to that chain leaves it on its way, to be asked again while the swap is followed.
 */
async function arrival(record: SwapRecord, state: FollowState): Promise<FollowState> {
  if (state.status !== "delivered" || state.arrival === "confirmed") return state;
  const packet = state.fillTxHash ? await getSolvedPacket(state.fillTxHash).catch(() => undefined) : undefined;
  if (packet && String(packet.dstChainId) === intentChainId(record.dstChainKey)) {
    return { ...state, arrival: "confirmed", dstTxHash: packet.dstTxHash };
  }
  const followed = state.fillTxHash !== undefined && Date.now() < SWAP.waitUntil(record, 0);
  return followed ? { ...state, retryAfterSec: RETRY_AFTER_SEC } : state;
}

// One check per caller, quote and tx at a time: submit-tx is rate-limited per caller.
const inFlight = new Map<string, Promise<TrackResult>>();

/** `trackSwap`, repeated every few seconds while the swap waits (`readWhileWaiting`). */
export function trackSwapWaiting(input: TrackInput): Promise<TrackResult> {
  return readWhileWaiting(
    () => trackSwap(input),
    result => isWaiting(result),
    result => `${result.status}:${"stage" in result ? result.stage : "reason" in result ? result.reason : ""}`,
  );
}

export async function trackSwap({ txHash: named, quoteId }: TrackInput): Promise<TrackResult> {
  const record = await swapRecord(quoteId);
  if (!record) return { txHash: named.trim(), quoteId, status: "not_found" };
  const source = sourceOf(record);
  const txHash = sourceTxHash(source, named, "swap");
  const key = JSON.stringify([callerKeyHash(), quoteId, txHash]);
  let pending = inFlight.get(key);
  if (!pending) {
    const base: SwapRef = {
      txHash,
      quoteId,
      chain: source.chain,
      intentHash: intentHash(record.intent),
      minimumReceived: record.minimumReceived,
      toChain: toChain(record.dstChainKey),
    };
    pending = follow(SWAP, { record, source, txHash })
      .then(state => arrival(record, state))
      .then(state => ({ ...base, ...state }))
      .finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return pending;
}
