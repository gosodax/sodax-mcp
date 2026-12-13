/** A bridge's state from the record kept at prepare and the bridge service's row for its transaction. Pure. */

import { type FollowState, RETRY_AFTER_SEC, executedOnSend, stageOf } from "../shared/states.js";
import { isHubChain } from "../sodax.js";
import type { BridgeTxStatus } from "./bridgeApi.js";
import type { BridgeRecord } from "./records.js";

/**
 * An executed row ends where the relay delivered the transaction it was given. From a spoke that is the hub, which
 * pays the recipient there or sends the tokens on: the row doesn't say that last step ran (`track.ts` asks the relay).
 * From Sonic the transaction is the hub's own, and the relay delivered it on the destination chain: the arrival.
 */
export function executed(record: BridgeRecord, deliveredIn: string | undefined): FollowState {
  if (!isHubChain(record.srcChainKey)) {
    return { status: "delivered", arrival: "final_hop", ...(deliveredIn && { hubTxHash: deliveredIn }) };
  }
  return deliveredIn && !executedOnSend(record.dstChainKey)
    ? { status: "delivered", arrival: "confirmed", dstTxHash: deliveredIn }
    : { status: "delivered", arrival: "final_hop", ...(deliveredIn && { dstTxHash: deliveredIn }) };
}

/**
 * A row the service failed or gave up on is stale, not a verdict (the SDK's rule, `getDetailedStatus`): the relay may
 * have carried the bridge anyway, late or by hand, so `track.ts` asks it first, then takes this row's word.
 */
export const isStale = (row: BridgeTxStatus) => row.status === "failed" || Boolean(row.abandonedAt);

export function bridgeState(record: BridgeRecord, row: BridgeTxStatus): FollowState {
  // Given up on, whatever step it stopped at: its operators were paged.
  if (row.abandonedAt) return { status: "needs_support", reason: "abandoned" };
  const deliveredIn = row.result?.dstIntentTxHash;
  switch (row.status) {
    case "executed":
      return executed(record, deliveredIn);
    // Past the service's retries; its `abandonedAt`, which pages its operators, can come a little later. Wait for it,
    // bounded by the bridge's wait.
    case "failed":
      return { status: "in_progress", stage: "relaying", retryAfterSec: RETRY_AFTER_SEC };
    case "pending":
      return { status: "pending", reason: "queued", retryAfterSec: RETRY_AFTER_SEC };
    default:
      return {
        status: "in_progress",
        stage: stageOf(row.status, ["relaying", "relayed"]),
        retryAfterSec: RETRY_AFTER_SEC,
      };
  }
}
