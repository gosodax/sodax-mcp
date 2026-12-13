/**
 * Where a sent swap or bridge is, in the six states both share. Each is worked out from the record kept at prepare
 * and the backend's row alone (`swap/status.ts`, `bridge/status.ts`): nothing here is remembered between calls.
 */

import { isBitcoinChainKey, isInjectiveChainKey } from "@sodax/types";

/** Whether the tokens are known to be at the recipient, or only on their way from the hub. */
export type Arrival = "confirmed" | "final_hop";

/**
 * On Bitcoin and Injective the relay calls a packet executed once it sent the transaction, before that chain ran it:
 * a delivery there is never `confirmed`.
 */
export const executedOnSend = (chainKey: string) =>
  isBitcoinChainKey(chainKey as never) || isInjectiveChainKey(chainKey as never);

export type NeedsSupport =
  /** The backend failed it and nothing here says the funds are on their way back. */
  | "failed"
  /** The backend gave up on it: its operators were paged. */
  | "abandoned"
  /** submit-tx refused it, so the backend never took it. */
  | "submit_refused"
  /** submit-tx already holds this tx with other data. */
  | "submitted_differently"
  /** The tx sends more than one deposit: the services follow one per tx, maybe another's. */
  | "multiple_messages"
  /** The hub took the deposit, but its calls after it failed: the tokens wait in the user's hub wallet. */
  | "held_on_hub"
  /** Still not finished long past the time it should take. */
  | "stalled"
  /** The hub ran the transaction's packet but the lending pool did not do the action: nothing moved back by itself. */
  | "hub_refused";

/**
 * Where an in-progress action is: a service's own step, a sent cancel, a refund past the deadline, or a step not known
 * here.
 */
export const STAGES = [
  "relaying",
  "relayed",
  "posting_execution",
  "posted_execution",
  "cancelling",
  "refunding",
  "unknown",
] as const;
export type Stage = (typeof STAGES)[number];

/** A service's status as a stage: one of its `steps`, else `unknown`, waited on until the wait's bound. */
export const stageOf = (status: string, steps: readonly Stage[]): Stage =>
  steps.find(step => step === status) ?? "unknown";

export type FollowState =
  /** No record for that id here: it expired, or this server restarted. */
  | { status: "not_found" }
  | { status: "pending"; reason: "not_mined" | "submitted" | "queued"; retryAfterSec: number }
  | { status: "in_progress"; stage: Stage; hubTxHash?: string; retryAfterSec: number }
  | {
      status: "delivered";
      arrival: Arrival;
      hubTxHash?: string;
      fillTxHash?: string;
      /** The transaction on the destination chain: the arrival once `confirmed`, else the one to look up there. */
      dstTxHash?: string;
      /** With `final_hop`, while a later call can still confirm the arrival. */
      retryAfterSec?: number;
    }
  /**
   * It won't complete, and the funds are back, on their way back, or in its open intent: refunded after its deadline,
   * sooner by a cancel.
   */
  | { status: "failed"; funds: "returned" | "returning" | "cancel_to_recover" }
  | { status: "needs_support"; reason: NeedsSupport; alerted: boolean };

export type Waiting = Extract<FollowState, { status: "pending" | "in_progress" }>;

export const isWaiting = (state: FollowState): state is Waiting =>
  state.status === "pending" || state.status === "in_progress";

/** How often a waiting swap or bridge is worth asking about again. */
export const RETRY_AFTER_SEC = 15;
