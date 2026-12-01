/** A bridge's state from the record kept at prepare and the bridge service's row for its transaction. Pure. */

import { type FollowState, RETRY_AFTER_SEC } from "../shared/states.js";
import type { BridgeTxStatus } from "./bridgeApi.js";
import type { BridgeRecord } from "./records.js";

export function bridgeState(_record: BridgeRecord, row: BridgeTxStatus): FollowState {
  // Given up on, whatever step it stopped at: its operators were paged.
  if (row.abandonedAt) return { status: "needs_support", reason: "abandoned", alerted: false };
  const hubTxHash = row.result?.dstIntentTxHash;
  switch (row.status) {
    case "executed":
      // The row ends where the relay delivered the deposit: the hub, which pays the recipient there or sends the tokens
      // on to another chain. Nothing here reads that last step, so it is never called arrived.
      if (!hubTxHash) return { status: "in_progress", stage: "relaying", retryAfterSec: RETRY_AFTER_SEC };
      return { status: "delivered", arrival: "final_hop", hubTxHash };
    case "failed":
      return { status: "needs_support", reason: "failed", alerted: false };
    case "pending":
      return { status: "pending", reason: "queued", retryAfterSec: RETRY_AFTER_SEC };
    default:
      return {
        status: "in_progress",
        stage: row.status === "relaying" || row.status === "relayed" ? row.status : "unknown",
        ...(hubTxHash && { hubTxHash }),
        retryAfterSec: RETRY_AFTER_SEC,
      };
  }
}
