/**
 * `sodax_bridge_submit_and_track`: where a sent bridge is, from the bridge service's own record of it. The first call
 * submits the transaction with the relay data kept at prepare; every call reports the service's status
 * (`follow.ts`). Never blocks for long, and a repeat never does harm.
 */

import { logger } from "../logger.js";
import { keptSourceOf, sourceTxHash } from "../shared/chain.js";
import { type Followed, type Sent, follow, followWaiting, once, stuck } from "../shared/follow.js";
import { hookFailedIn } from "../shared/hubTx.js";
import { arrival, packetTo } from "../shared/lastHop.js";
import { toChain } from "../shared/resolver.js";
import { markOf } from "../shared/sentTx.js";
import { HUB_ID } from "../shared/sourceTx.js";
import type { FollowState } from "../shared/states.js";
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
    const state = isStale(row) ? await relayedAnyway(sent, row) : bridgeState(sent.record, row);
    return arrival(sent.record, await heldOnHub(sent, state), now);
  },
  waitUntil: (_record, trackedSince) => trackedSince + BRIDGE_WAIT_MS,
};

/** The relay's packet a row waits for: from a spoke the deposit's to the hub, from Sonic the hub's to the destination. */
function rowPacket({ record, txHash }: Sent<BridgeRecord>) {
  // The hub's own relay id is `HUB_ID`, so a Sonic source needs no case of its own.
  const srcId = intentChainId(record.srcChainKey);
  const dstId = isHubChain(record.srcChainKey) ? intentChainId(record.dstChainKey) : HUB_ID;
  return srcId && dstId ? packetTo(srcId, txHash, dstId) : undefined;
}

/**
 * A stale row's bridge, as the relay has it: the packet the row waited for, executed after all (late, or relayed by
 * hand), goes on as an executed row's would. Else the row stands: the service retries a failed one until it gives up.
 */
async function relayedAnyway(sent: Sent<BridgeRecord>, row: BridgeTxStatus): Promise<FollowState> {
  const ranIn = (await rowPacket(sent))?.ranIn;
  return ranIn ? executed(sent.record, ranIn) : bridgeState(sent.record, row);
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
