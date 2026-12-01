/** A bridge's state from the record kept at prepare and the bridge service's row for its transaction. Pure. */

import { isBitcoinChainKey, isInjectiveChainKey } from "@sodax/types";
import { type FollowState, RETRY_AFTER_SEC } from "../shared/states.js";
import { isHubChain } from "../sodax.js";
import type { BridgeTxStatus } from "./bridgeApi.js";
import type { BridgeRecord } from "./records.js";

/** On Bitcoin and Injective the relay calls a packet executed once it sent the transaction, before that chain ran it. */
const sentOnly = (chainKey: string) => isBitcoinChainKey(chainKey as never) || isInjectiveChainKey(chainKey as never);

/**
 * An executed row ends where the relay delivered the transaction it was given. From a spoke that is the hub, which
 * pays the recipient there or sends the tokens on: nothing here reads that last step, so it is never called arrived.
 * From Sonic the transaction is the hub's own, and the relay delivered it on the destination chain: the arrival.
 */
function executed(record: BridgeRecord, deliveredIn: string | undefined): FollowState {
  if (!isHubChain(record.srcChainKey)) {
    return { status: "delivered", arrival: "final_hop", ...(deliveredIn && { hubTxHash: deliveredIn }) };
  }
  return deliveredIn && !sentOnly(record.dstChainKey)
    ? { status: "delivered", arrival: "confirmed", dstTxHash: deliveredIn }
    : { status: "delivered", arrival: "final_hop", ...(deliveredIn && { dstTxHash: deliveredIn }) };
}

export function bridgeState(record: BridgeRecord, row: BridgeTxStatus): FollowState {
  // Given up on, whatever step it stopped at: its operators were paged.
  if (row.abandonedAt) return { status: "needs_support", reason: "abandoned", alerted: false };
  const deliveredIn = row.result?.dstIntentTxHash;
  switch (row.status) {
    case "executed":
      return executed(record, deliveredIn);
    case "failed":
      return { status: "needs_support", reason: "failed", alerted: false };
    case "pending":
      return { status: "pending", reason: "queued", retryAfterSec: RETRY_AFTER_SEC };
    default:
      return {
        status: "in_progress",
        stage: row.status === "relaying" || row.status === "relayed" ? row.status : "unknown",
        retryAfterSec: RETRY_AFTER_SEC,
      };
  }
}
