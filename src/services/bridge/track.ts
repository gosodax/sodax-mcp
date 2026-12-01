/**
 * `sodax_bridge_submit_and_track`: where a sent bridge is, from the bridge service's own record of it. The first call
 * submits the transaction with the relay data kept at prepare; every call reports the service's status
 * (`follow.ts`). Never blocks for long, and a repeat never does harm.
 */

import { logger } from "../logger.js";
import { callerKeyHash } from "../requestContext.js";
import { sourceChainFor, sourceTxHash } from "../shared/chain.js";
import { ActionError } from "../shared/errors.js";
import { type Followed, follow } from "../shared/follow.js";
import { toChain } from "../shared/resolver.js";
import type { Source } from "../shared/sources/types.js";
import { type FollowState, isWaiting } from "../shared/states.js";
import type { ChainInfo } from "../sodaxApi.js";
import { readWhileWaiting } from "../trackWait.js";
import { type BridgeTxStatus, getBridgeTxStatus, submitBridgeTx } from "./bridgeApi.js";
import { getBridgeCatalog } from "./catalog.js";
import { BRIDGE_WAIT_MS, type BridgeRecord, bridgeRecords } from "./records.js";
import { bridgeState } from "./status.js";

export interface BridgeRef {
  txHash: string;
  bridgeId: string;
  chain?: ChainInfo;
  /** Where the bridge delivers, from its build. */
  toChain?: ChainInfo;
}

export type BridgeTrack = BridgeRef & FollowState;

export type TrackInput = { txHash: string; bridgeId: string };

const BRIDGE: Followed<BridgeRecord, BridgeTxStatus> = {
  product: "bridge",
  records: bridgeRecords,
  status: ({ source, txHash }) => getBridgeTxStatus(txHash, source.chain.key),
  async submit({ record, source, txHash }) {
    await submitBridgeTx({
      txHash,
      srcChainKey: source.chain.key,
      walletAddress: record.srcAddress,
      relayData: record.relayData,
    });
    logger.info(
      { "chain.key": source.chain.key, "bridge.id": record.id, "tx.hash": txHash },
      "Submitted a bridge deposit",
    );
  },
  toState: ({ record }, row) => bridgeState(record, row),
  waitUntil: (_record, trackedSince) => trackedSince + BRIDGE_WAIT_MS,
};

function sourceOf(record: BridgeRecord): Source {
  const chain = toChain(record.srcChainKey);
  return { ...sourceChainFor(getBridgeCatalog(), chain, true), chain };
}

// One check per caller, bridge and tx at a time: submit-tx is rate-limited per caller.
const inFlight = new Map<string, Promise<BridgeTrack>>();

/** `trackBridge`, repeated every few seconds while the bridge waits (`readWhileWaiting`). */
export function trackBridgeWaiting(input: TrackInput): Promise<BridgeTrack> {
  return readWhileWaiting(
    () => trackBridge(input),
    result => isWaiting(result),
    result => `${result.status}:${"stage" in result ? result.stage : "reason" in result ? result.reason : ""}`,
  );
}

export async function trackBridge({ txHash: named, bridgeId }: TrackInput): Promise<BridgeTrack> {
  const record = await bridgeRecords.get(bridgeId);
  if (record === "key_mismatch") {
    throw new ActionError("QUOTE_KEY_MISMATCH", "That bridge was prepared with another SODAX API key.");
  }
  if (!record) return { txHash: named.trim(), bridgeId, status: "not_found" };
  const source = sourceOf(record);
  const txHash = sourceTxHash(source, named, "bridge");
  const key = JSON.stringify([callerKeyHash(), bridgeId, txHash]);
  let pending = inFlight.get(key);
  if (!pending) {
    const base: BridgeRef = { txHash, bridgeId, chain: source.chain, toChain: toChain(record.dstChainKey) };
    pending = follow(BRIDGE, { record, source, txHash })
      .then(state => ({ ...base, ...state }))
      .finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return pending;
}
