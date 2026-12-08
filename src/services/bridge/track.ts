/**
 * `sodax_bridge_submit_and_track`: where a sent bridge is, from the bridge service's own record of it. The first call
 * submits the transaction with the relay data kept at prepare; every call reports the service's status
 * (`follow.ts`). Never blocks for long, and a repeat never does harm.
 */

import { logger } from "../logger.js";
import { sourceChainFor, sourceTxHash } from "../shared/chain.js";
import { ActionError } from "../shared/errors.js";
import { type Followed, follow, followWaiting, once } from "../shared/follow.js";
import { arrival } from "../shared/lastHop.js";
import { toChain } from "../shared/resolver.js";
import { markOf } from "../shared/sentTx.js";
import type { Source } from "../shared/sources/types.js";
import type { FollowState } from "../shared/states.js";
import type { ChainInfo } from "../sodaxApi.js";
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
  // From a spoke the deposit's message carries the build's relay payload; from Sonic its calldata is the build's own.
  mark: ({ record, source }) => markOf(source, record.relayData.payload, record.depositCalldata),
  toState: ({ record }, row, now) => arrival(record, bridgeState(record, row), now),
  waitUntil: (_record, trackedSince) => trackedSince + BRIDGE_WAIT_MS,
};

function sourceOf(record: BridgeRecord): Source {
  const chain = toChain(record.srcChainKey);
  return { ...sourceChainFor(getBridgeCatalog(), chain, true), chain };
}

/** `trackBridge`, repeated every few seconds while the bridge waits. */
export const trackBridgeWaiting = (input: TrackInput): Promise<BridgeTrack> => followWaiting(() => trackBridge(input));

export async function trackBridge({ txHash: named, bridgeId }: TrackInput): Promise<BridgeTrack> {
  const record = await bridgeRecords.get(bridgeId);
  if (record === "key_mismatch") {
    throw new ActionError("QUOTE_KEY_MISMATCH", "That bridge was prepared with another SODAX API key.");
  }
  if (!record) return { txHash: named.trim(), bridgeId, status: "not_found" };
  const source = sourceOf(record);
  const txHash = sourceTxHash(source, named, "bridge");
  const base: BridgeRef = { txHash, bridgeId, chain: source.chain, toChain: toChain(record.dstChainKey) };
  const state = await once([bridgeId, txHash], () => follow(BRIDGE, { record, source, txHash }));
  return { ...base, ...state };
}
