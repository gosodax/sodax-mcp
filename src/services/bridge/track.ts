/**
 * `sodax_bridge_submit_and_track`: where a sent bridge is, from the bridge service's own record of it. The first call
 * submits the transaction with the relay data kept at prepare; every call reports the service's status
 * (`follow.ts`). Never blocks for long, and a repeat never does harm.
 */

import { logger } from "../logger.js";
import { keptSourceOf, sourceTxHash } from "../shared/chain.js";
import { ActionError } from "../shared/errors.js";
import { type Followed, type Sent, follow, followWaiting, once, stuck } from "../shared/follow.js";
import { hookFailedIn } from "../shared/hubTx.js";
import { HUB_ID, arrival, packetTo } from "../shared/lastHop.js";
import { waitedUntil } from "../shared/recordStore.js";
import { toChain } from "../shared/resolver.js";
import { markOf } from "../shared/sentTx.js";
import { type FollowState, RETRY_AFTER_SEC } from "../shared/states.js";
import { intentChainId, isHubChain } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { type BridgeTxStatus, getBridgeTxStatus, submitBridgeTx } from "./bridgeApi.js";
import { getBridgeCatalog } from "./catalog.js";
import { BRIDGE_WAIT_MS, type BridgeRecord, bridgeRecords } from "./records.js";
import { bridgeState, executed, isStale } from "./status.js";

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
  // From a spoke the deposit's message carries the build's relay payload; from Sonic its calldata is the build's own.
  mark: ({ record, source }) => markOf(source, record.relayData.payload, record.depositCalldata),
  async toState(sent, row, now) {
    const state = isStale(row) ? await relayedAnyway(sent, row, now) : bridgeState(sent.record, row);
    return arrival(sent.record, await heldOnHub(sent, state), now);
  },
  waitUntil: (_record, trackedSince) => trackedSince + BRIDGE_WAIT_MS,
};

/**
 * A stale row's bridge, as the relay has it: the packet the row waited for, executed after all (late, or relayed by
 * hand), goes on as an executed row's would. One the service gave up on was paged already. A failed one whose packet is
 * still on its way is waited for as any bridge on its way is; with none, or once that wait is over, it is a person's,
 * with the operator alerted: the relay has no failed state, so a packet it can't run stays on its way for good.
 */
async function relayedAnyway(sent: Sent<BridgeRecord>, row: BridgeTxStatus, now: number): Promise<FollowState> {
  const { record, txHash } = sent;
  // From a spoke the row waits for the deposit's packet to the hub; from Sonic, for the hub's to the destination.
  const fromHub = isHubChain(record.srcChainKey);
  const srcId = fromHub ? HUB_ID : intentChainId(record.srcChainKey);
  const dstId = fromHub ? intentChainId(record.dstChainKey) : HUB_ID;
  // A first call's wait starts now, as the clock it starts does.
  const waited = now >= waitedUntil((record.trackedSince ?? now) + BRIDGE_WAIT_MS, record);
  const packet =
    srcId && dstId
      ? await packetTo(srcId, txHash, dstId).catch(error => {
          // Past the wait a relay that can't be read counts as no packet on its way: the row goes to a person.
          if (waited && error instanceof ActionError && error.retryable) return undefined;
          throw error;
        })
      : undefined;
  if (packet?.ranIn) return executed(record, packet.ranIn);
  if (row.abandonedAt) return bridgeState(record, row);
  if (packet?.onItsWay && !waited) return { status: "in_progress", stage: "relaying", retryAfterSec: RETRY_AFTER_SEC };
  return stuck("bridge", sent, "failed");
}

/**
 * A bridge the hub took from a spoke whose hub wallet calls failed (`HookFailed`): the tokens wait in that wallet, and
 * no packet will ever carry them on.
 */
async function heldOnHub(sent: Sent<BridgeRecord>, state: FollowState): Promise<FollowState> {
  if (state.status !== "delivered" || !state.hubTxHash || isHubChain(sent.record.srcChainKey)) return state;
  return (await hookFailedIn(state.hubTxHash)) ? stuck("bridge", sent, "held_on_hub") : state;
}

/** `trackBridge`, repeated every few seconds while the bridge waits. */
export const trackBridgeWaiting = (input: TrackInput): Promise<BridgeTrack> => followWaiting(() => trackBridge(input));

export async function trackBridge({ txHash: named, bridgeId }: TrackInput): Promise<BridgeTrack> {
  const record = await bridgeRecords.own(bridgeId);
  if (!record) return { txHash: named.trim(), bridgeId, status: "not_found" };
  const source = keptSourceOf(getBridgeCatalog(), record.srcChainKey);
  const txHash = sourceTxHash(source, named, "bridge");
  const base: BridgeRef = { txHash, bridgeId, chain: source.chain, toChain: toChain(record.dstChainKey) };
  const state = await once([bridgeId, txHash], () => follow(BRIDGE, { record, source, txHash }));
  return { ...base, ...state };
}
