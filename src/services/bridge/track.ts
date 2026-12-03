/**
 * `sodax_bridge_submit_and_track`: where a sent bridge is, from the bridge service's own record of it. The first call
 * submits the transaction with the relay data kept at prepare; every call reports the service's status
 * (`follow.ts`). Never blocks for long, and a repeat never does harm.
 */

import { logger } from "../logger.js";
import { getRelayTransactionPackets } from "../relay.js";
import { sourceChainFor, sourceTxHash } from "../shared/chain.js";
import { ActionError } from "../shared/errors.js";
import { type Followed, follow, followWaiting, once } from "../shared/follow.js";
import { toChain } from "../shared/resolver.js";
import { HUB_RELAY_ID } from "../shared/sourceTx.js";
import type { Source } from "../shared/sources/types.js";
import { type FollowState, RETRY_AFTER_SEC, executedOnSend } from "../shared/states.js";
import { bounded, intentChainId, isHubChain } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { TtlCache } from "../ttlCache.js";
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
  mark: ({ record, source }) =>
    source.kind === "spoke" ? record.relayData.payload : { calldata: record.depositCalldata ?? "" },
  toState: ({ record }, row, now) => arrival(record, bridgeState(record, row), now),
  waitUntil: (_record, trackedSince) => trackedSince + BRIDGE_WAIT_MS,
};

/** How long the hub's packet to the destination chain is waited for, from the first call that saw the hub run. */
export const LAST_HOP_WAIT_MS = 3 * 60 * 1000;
const PACKET_READ_MS = 8_000;
const TX_HASH = /^[A-Za-z0-9:_-]{1,128}$/;
// When this server first saw the hub run a bridge. Kept here, not on the record: a restart only waits again.
const hubRanSince = new TtlCache(60 * 60 * 1000, 10_000);

/** Test only. */
export const clearLastHopMemo = (): void => hubRanSince.clear();

/**
 * A bridge the hub ran for another chain: whether the relay delivered the hub transaction's packet there, asked of
 * the relay. A hub transaction whose calls failed sends no packet, so only an executed one is the arrival; until
 * then the bridge is on its way, asked again for `LAST_HOP_WAIT_MS`. To Sonic the hub pays in that same transaction,
 * which nothing here reads; where a delivered packet only says the relay sent the transaction, there is nothing to ask.
 */
async function arrival(record: BridgeRecord, state: FollowState, now: number): Promise<FollowState> {
  if (state.status !== "delivered" || state.arrival === "confirmed" || !state.hubTxHash) return state;
  const dstChainId = intentChainId(record.dstChainKey);
  if (!dstChainId || isHubChain(record.dstChainKey) || executedOnSend(record.dstChainKey)) return state;
  const params = { chain_id: HUB_RELAY_ID.toString(), tx_hash: state.hubTxHash };
  const packets = await bounded({ label: "relay packets", timeoutMs: PACKET_READ_MS }, () =>
    getRelayTransactionPackets(params),
  ).catch(() => undefined);
  const delivered =
    packets?.success && Array.isArray(packets.data)
      ? packets.data.find(packet => String(packet.dst_chain_id) === dstChainId && packet.status === "executed")
      : undefined;
  if (typeof delivered?.dst_tx_hash === "string" && TX_HASH.test(delivered.dst_tx_hash)) {
    return { ...state, arrival: "confirmed", dstTxHash: delivered.dst_tx_hash };
  }
  const since = hubRanSince.get<number>(record.id) ?? now;
  hubRanSince.set(record.id, since);
  return now - since < LAST_HOP_WAIT_MS ? { ...state, retryAfterSec: RETRY_AFTER_SEC } : state;
}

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
