/** A swap's state from the record kept at prepare and the swap service's row for its transaction. Pure. */

import { EVM_TX_HASH_PATTERN } from "../../constants.js";
import { type FollowState, RETRY_AFTER_SEC } from "../shared/states.js";
import { isHubChain } from "../sodax.js";
import type { SwapRecord } from "./records.js";
import type { SubmitTxStatus } from "./swapsApi.js";

/** The swap service's steps between queued and solved, in order. */
const STAGES: readonly string[] = ["relaying", "relayed", "posting_execution", "posted_execution"];
/** How long a sent cancel is waited for before a person looks: the hub runs it within the relay's couple of minutes. */
export const CANCEL_WAIT_MS = 10 * 60 * 1000;
/** A swap is followed this long past its deadline: its refund starts within it. */
export const SWAP_GRACE_MS = 30 * 60 * 1000;
/** How long past its deadline a quote is kept: a cancel sent at the end of the grace is still waited for. */
export const SWAP_KEEP_MS = SWAP_GRACE_MS + CANCEL_WAIT_MS;

export const deadlineMs = (record: Pick<SwapRecord, "intent">) => Number(record.intent.deadline) * 1000;

export type NotCancellable = "not_submitted" | "solved" | "cancelled" | "refunding" | "not_on_hub_yet";

/**
 * Why a submitted swap can't be cancelled, or `undefined` if it can: only an intent on the hub that isn't solved,
 * cancelled or being refunded. A cancel and a fill exclude each other on chain.
 */
export function whyNotCancellable(row: SubmitTxStatus | null): NotCancellable | undefined {
  if (!row) return "not_submitted";
  if (row.status === "solved") return "solved";
  if (row.intentCancelled) return "cancelled";
  if (row.relayedForRefundAt) return "refunding";
  return row.result?.dstIntentTxHash ? undefined : "not_on_hub_yet";
}

/** A cancel the user sent that the row doesn't show yet: waited for, then a person's. */
function cancelSent(record: SwapRecord, now: number): FollowState {
  return now - (record.cancelSentAt ?? 0) < CANCEL_WAIT_MS
    ? { status: "in_progress", stage: "cancelling", retryAfterSec: RETRY_AFTER_SEC }
    : { status: "needs_support", reason: "cancel_unconfirmed", alerted: false };
}

export function swapState(record: SwapRecord, row: SubmitTxStatus, now: number): FollowState {
  const hubTxHash = row.result?.dstIntentTxHash;
  const fill = row.result?.fillTxHash;
  switch (row.status) {
    case "solved": {
      // The fill is on the hub: to another chain the tokens travel one more hop, confirmed apart (`track.ts`).
      const arrival = isHubChain(record.dstChainKey) ? "confirmed" : "final_hop";
      const fillTxHash = fill && EVM_TX_HASH_PATTERN.test(fill) ? fill : undefined;
      return {
        status: "delivered",
        arrival,
        ...(hubTxHash && { hubTxHash }),
        ...(fillTxHash && { fillTxHash }),
        ...(arrival === "confirmed" && fillTxHash && { dstTxHash: fillTxHash }),
      };
    }
    case "failed":
      if (row.intentCancelled) return { status: "failed", funds: "returned" };
      if (row.relayedForRefundAt) return { status: "failed", funds: "returning" };
      if (record.cancelTxHash) return cancelSent(record, now);
      if (whyNotCancellable(row) === undefined) return { status: "failed", funds: "cancel_to_recover" };
      return { status: "needs_support", reason: row.abandonedAt ? "abandoned" : "failed", alerted: false };
    case "pending":
      if (record.cancelTxHash) return cancelSent(record, now);
      return { status: "pending", reason: "queued", retryAfterSec: RETRY_AFTER_SEC };
    default:
      if (record.cancelTxHash) return cancelSent(record, now);
      // A status added upstream is waited on like a step: the wait's bound ends it.
      return {
        status: "in_progress",
        stage: STAGES.includes(row.status) ? row.status : "unknown",
        ...(hubTxHash && { hubTxHash }),
        retryAfterSec: RETRY_AFTER_SEC,
      };
  }
}
