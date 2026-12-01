/**
 * `sodax_swap_cancel`, in two calls. The first returns the unsigned cancel for the user's wallet, built from the
 * quote's own intent and checked before anyone signs it (the source adapter's `cancelStep`). The second, with the
 * sent cancel's hash, hands it to the relay where the source needs one, then reports what the swap service says of
 * the swap. A cancel is taken once per quote: after it, no other is offered.
 */

import { sourceTxHash } from "../shared/chain.js";
import { ActionError } from "../shared/errors.js";
import { checkSent } from "../shared/sentTx.js";
import type { CancelStep, Source } from "../shared/sources/types.js";
import { RETRY_AFTER_SEC } from "../shared/states.js";
import { cancelPayload, intentHash } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { type SwapRecord, swapRecords } from "./records.js";
import { CANCEL_WAIT_MS, type NotCancellable, whyNotCancellable } from "./status.js";
import { type SubmitTxStatus, getSubmitTxStatus, relaySpokeTx } from "./swapsApi.js";
import { sourceOf, swapRecord } from "./track.js";

export type CancelState =
  /** No quote for that id here: it expired, or this server restarted. */
  | { status: "not_found" }
  | { status: "not_cancellable"; reason: NotCancellable }
  | { status: "ready"; steps: [CancelStep] }
  /** The sent cancel is with the relay or the hub; the swap service doesn't show the swap cancelled yet. */
  | { status: "cancelling"; cancelTxHash: string; retryAfterSec: number }
  | { status: "cancelled"; cancelTxHash?: string }
  /** Sent long enough ago to have shown: a person looks. No other cancel is built. */
  | { status: "cancel_unconfirmed"; cancelTxHash: string };

export type CancelResult = { txHash: string; quoteId: string; chain?: ChainInfo; intentHash?: string } & CancelState;

export type CancelInput = { txHash: string; quoteId: string; cancelTxHash?: string };

/** A sent cancel that isn't one the relay or the hub would act on: the right hash is asked for. */
function wrongCancel(chain: string, reason: "reverted" | "no_log"): ActionError {
  const message =
    reason === "reverted" ? `That cancel failed on ${chain}.` : `That transaction on ${chain} isn't a SODAX cancel.`;
  return new ActionError("INVALID_TX_HASH", message, {
    nextStep:
      reason === "reverted"
        ? "Nothing was cancelled, only gas was spent: call sodax_swap_cancel again without cancelTxHash for a new cancel to send."
        : "Ask the user for the hash of the cancel transaction their wallet sent, and call again with it as cancelTxHash.",
    details: { field: "cancelTxHash", reason },
  });
}

/** What the swap service says of a swap whose cancel was sent. */
function afterCancel(record: SwapRecord, row: SubmitTxStatus | null, now: number): CancelState {
  const cancelTxHash = record.cancelTxHash as string;
  if (row?.intentCancelled) return { status: "cancelled", cancelTxHash };
  if (row?.status === "solved") return { status: "not_cancellable", reason: "solved" };
  if (row?.relayedForRefundAt) return { status: "not_cancellable", reason: "refunding" };
  return now - (record.cancelSentAt ?? 0) < CANCEL_WAIT_MS
    ? { status: "cancelling", cancelTxHash, retryAfterSec: RETRY_AFTER_SEC }
    : { status: "cancel_unconfirmed", cancelTxHash };
}

/**
 * Takes the cancel the user's wallet sent: relayed where the source needs it, then kept on the record, once. One not
 * mined yet is `waiting`: nothing is kept until it ran, so a hash that never lands doesn't stand in the way of another.
 */
async function takeCancel(record: SwapRecord, source: Source, cancelTxHash: string): Promise<SwapRecord | "waiting"> {
  const sent = await checkSent(source, cancelTxHash, "cancel");
  if (sent === "not_mined" || sent === "unseen") return "waiting";
  if (sent !== "ok") throw wrongCancel(source.chain.name, sent);
  // On the hub the cancel ran where the intent is; from a spoke the relay carries it there.
  if (source.kind === "spoke") {
    const payload = cancelPayload(record.intent);
    if (!payload)
      throw new ActionError("INTERNAL", "Couldn't work out the cancel this swap needs.", { retryable: false });
    const data = source.adapter.commitsHash ? { address: record.intent.creator, payload } : undefined;
    if (!(await relaySpokeTx(record.intent.srcChain, cancelTxHash, data))) {
      throw new ActionError("UPSTREAM_UNAVAILABLE", "The SODAX relay didn't take the cancel.");
    }
  }
  return swapRecords.cancelSent(record, cancelTxHash);
}

export async function cancelSwap(input: CancelInput): Promise<CancelResult> {
  const { quoteId } = input;
  const found = await swapRecord(quoteId);
  if (!found) return { txHash: input.txHash.trim(), quoteId, status: "not_found" };
  const source = sourceOf(found);
  const txHash = sourceTxHash(source, input.txHash, "swap");
  const base = { txHash, quoteId, chain: source.chain, intentHash: intentHash(found.intent) };
  const row = await getSubmitTxStatus(txHash, source.chain.key);
  let record = found;
  if (input.cancelTxHash && !found.cancelTxHash) {
    const cancelTxHash = sourceTxHash(source, input.cancelTxHash, "swap", "cancelTxHash");
    const taken = await takeCancel(found, source, cancelTxHash);
    if (taken === "waiting") return { ...base, status: "cancelling", cancelTxHash, retryAfterSec: RETRY_AFTER_SEC };
    record = taken;
  }
  if (record.cancelTxHash) return { ...base, ...afterCancel(record, row, Date.now()) };
  const reason = whyNotCancellable(row);
  if (reason) return { ...base, status: "not_cancellable", reason };
  return { ...base, status: "ready", steps: [await source.adapter.cancelStep(source, record.intent)] };
}
