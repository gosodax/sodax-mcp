/**
 * An intent's state from the record kept at prepare and the swap service's row for its transaction: a swap's, a vault
 * deposit's or a withdraw's alike. Pure.
 */

import { EVM_TX_HASH_PATTERN, sameHex as same } from "../../../constants.js";
import { intentHash, isHubChain } from "../../sodax.js";
import { LAST_ANSWER_MS, waitedUntil } from "../recordStore.js";
import { type FollowState, RETRY_AFTER_SEC } from "../states.js";
import type { IntentRecord } from "./records.js";
import type { SubmitTxStatus } from "./types.js";

/** The swap service's steps between queued and solved, in order. */
const STAGES: readonly string[] = ["relaying", "relayed", "posting_execution", "posted_execution"];
/** How long a sent cancel is waited for before a person looks: the hub runs it within the relay's couple of minutes. */
export const CANCEL_WAIT_MS = 10 * 60 * 1000;
/** An intent is followed this long past its deadline: its refund starts within it. */
export const INTENT_GRACE_MS = 30 * 60 * 1000;
/** How long past its deadline a quote is kept: a cancel sent at the end of the grace is still waited for. */
export const INTENT_KEEP_MS = INTENT_GRACE_MS + CANCEL_WAIT_MS + LAST_ANSWER_MS;

export const deadlineMs = (record: Pick<IntentRecord, "intent">) => Number(record.intent.deadline) * 1000;

export type NotCancellable =
  | "not_submitted"
  | "solved"
  | "cancelled"
  | "refunding"
  | "not_on_hub_yet"
  | "too_late"
  /** Its flow serves no cancel for it (`IntentFlow.cancelRefusal`): it is followed to its fill or refund instead. */
  | "not_served";

/**
 * Why a submitted swap can't be cancelled, or `undefined` if it can: only an intent on the hub that isn't solved,
 * cancelled or being refunded. A cancel and a fill exclude each other on chain.
 * With no row, a deposit this server relayed for its refund (`refundRelayedAt`) is being refunded.
 */
export function whyNotCancellable(
  row: SubmitTxStatus | null,
  record?: { refundRelayedAt?: number },
): NotCancellable | undefined {
  if (!row) return record?.refundRelayedAt === undefined ? "not_submitted" : "refunding";
  if (row.status === "solved") return "solved";
  if (row.intentCancelled) return "cancelled";
  if (row.relayedForRefundAt) return "refunding";
  return row.result?.dstIntentTxHash ? undefined : "not_on_hub_yet";
}

/**
 * Whether a row is this quote's, where the row says: the service keys a row on its transaction alone, and stamps the
 * intent it followed once it posts the swap. `undefined` before that.
 */
export function rowIsOf(record: Pick<IntentRecord, "intent">, row: SubmitTxStatus): boolean | undefined {
  const followed = row.result?.intent_hash;
  return followed === undefined ? undefined : same(followed, intentHash(record.intent));
}

/** Whether a sent cancel is still worth waiting for: past it, or near the record's own end, a person looks. */
export const cancelWaited = (record: Pick<IntentRecord, "cancelSentAt" | "expiresAt">, now: number) =>
  now < waitedUntil((record.cancelSentAt ?? 0) + CANCEL_WAIT_MS, record);

/** Until when an intent is followed (epoch ms): its refund starts within the grace past its deadline. */
export const followedUntil = (record: Pick<IntentRecord, "intent">) => deadlineMs(record) + INTENT_GRACE_MS;

/**
 * The row's own end comes first, whatever was sent since: filled, cancelled, or being refunded. Then a cancel the user
 * sent, which no other state may hide: it is waited for, then a person's, and never offered again.
 */
export function intentState(record: IntentRecord, row: SubmitTxStatus, now: number): FollowState {
  const hubTxHash = row.result?.dstIntentTxHash;
  if (row.status === "solved") {
    // The fill is on the hub: to another chain the tokens travel one more hop, confirmed apart (`track.ts`).
    const arrival = isHubChain(record.dstChainKey) ? "confirmed" : "final_hop";
    const fill = row.result?.fillTxHash;
    const fillTxHash = fill && EVM_TX_HASH_PATTERN.test(fill) ? fill : undefined;
    return {
      status: "delivered",
      arrival,
      ...(hubTxHash && { hubTxHash }),
      ...(fillTxHash && { fillTxHash }),
      ...(arrival === "confirmed" && fillTxHash && { dstTxHash: fillTxHash }),
    };
  }
  if (row.intentCancelled) return { status: "failed", funds: "returned" };
  if (row.relayedForRefundAt) return { status: "failed", funds: "returning" };
  if (record.cancelTxHash) {
    return cancelWaited(record, now)
      ? { status: "in_progress", stage: "cancelling", retryAfterSec: RETRY_AFTER_SEC }
      : { status: "needs_support", reason: "cancel_unconfirmed", alerted: false };
  }
  switch (row.status) {
    case "failed":
      // A cancel is offered while this server can still wait for it: past that the quote is about to go.
      if (whyNotCancellable(row) === undefined && now < followedUntil(record)) {
        return { status: "failed", funds: "cancel_to_recover" };
      }
      return { status: "needs_support", reason: row.abandonedAt ? "abandoned" : "failed", alerted: false };
    case "pending":
      return { status: "pending", reason: "queued", retryAfterSec: RETRY_AFTER_SEC };
    default:
      // A status added upstream is waited on like a step: the wait's bound ends it.
      return {
        status: "in_progress",
        stage: STAGES.includes(row.status) ? row.status : "unknown",
        ...(hubTxHash && { hubTxHash }),
        retryAfterSec: RETRY_AFTER_SEC,
      };
  }
}
