/**
 * `sodax_bridge_submit_and_track`: where a sent bridge is, from the bridge service's own record of it. The first call
 * submits the transaction with the relay data kept at prepare; every call reports the service's status
 * (`follow.ts`). Never blocks for long, and a repeat never does harm.
 */

import { logger } from "../logger.js";
import { getRelayTransactionPackets } from "../relay.js";
import { sourceChainFor, sourceTxHash } from "../shared/chain.js";
import { ActionError } from "../shared/errors.js";
import { type Followed, type Sent, follow, followWaiting, once, stuck } from "../shared/follow.js";
import { hookFailedIn } from "../shared/hubTx.js";
import { waitedUntil } from "../shared/recordStore.js";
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
  mark: ({ record, source }) =>
    source.kind === "spoke" ? record.relayData.payload : { calldata: record.depositCalldata ?? "" },
  async toState(sent, row, now) {
    const state = isStale(row) ? await relayedAnyway(sent, row, now) : bridgeState(sent.record, row);
    return arrival(sent.record, await heldOnHub(sent, state), now);
  },
  waitUntil: (_record, trackedSince) => trackedSince + BRIDGE_WAIT_MS,
};

const HUB_ID = HUB_RELAY_ID.toString();

/** How long the hub's packet to the destination chain is waited for, from the first call that saw the hub run. */
export const LAST_HOP_WAIT_MS = 3 * 60 * 1000;
const PACKET_READ_MS = 8_000;
const TX_HASH = /^[A-Za-z0-9:_-]{1,128}$/;
// When this server first saw the hub run a bridge, by hub transaction: a second deposit under one build has its own.
// Kept here, not on the record: a restart only waits again.
const hubRanSince = new TtlCache(60 * 60 * 1000, 10_000);

/** Test only. */
export const clearLastHopMemo = (): void => hubRanSince.clear();

/**
 * A bridge the hub ran for another chain: whether the relay delivered the hub transaction's packet there, asked of
 * the relay. Only an executed packet is the arrival (one whose calls failed is held, `heldOnHub`); until then the
 * bridge is on its way, asked again for `LAST_HOP_WAIT_MS`. To Sonic the hub pays in that same transaction, which
 * nothing here reads; where a delivered packet only says the relay sent the transaction, there is nothing to ask.
 */
async function arrival(record: BridgeRecord, state: FollowState, now: number): Promise<FollowState> {
  if (state.status !== "delivered" || state.arrival === "confirmed" || !state.hubTxHash) return state;
  const dstChainId = intentChainId(record.dstChainKey);
  if (!dstChainId || isHubChain(record.dstChainKey) || executedOnSend(record.dstChainKey)) return state;
  // A relay that can't be read leaves it on its way.
  const dstTxHash = (await packetTo(HUB_ID, state.hubTxHash, dstChainId).catch(() => undefined))?.ranIn;
  if (dstTxHash) return { ...state, arrival: "confirmed", dstTxHash };
  const since = hubRanSince.get<number>(state.hubTxHash) ?? now;
  hubRanSince.set(state.hubTxHash, since);
  return now - since < LAST_HOP_WAIT_MS ? { ...state, retryAfterSec: RETRY_AFTER_SEC } : state;
}

// The relay's states of a packet still to run. Any other is no packet on its way.
const ON_ITS_WAY = new Set(["pending", "validating", "executing"]);

/**
 * The relay's packet `txHash` sent from chain `chainId` to chain `dstChainId`: `ranIn`, the transaction on that chain
 * once it executed there, and `onItsWay` while one is still to run. A relay that can't be read throws, to be retried:
 * it says nothing either way.
 */
async function packetTo(
  chainId: string,
  txHash: string,
  dstChainId: string,
): Promise<{ ranIn: string | undefined; onItsWay: boolean }> {
  const packets = await bounded({ label: "relay packets", timeoutMs: PACKET_READ_MS }, () =>
    getRelayTransactionPackets({ chain_id: chainId, tx_hash: txHash }),
  ).catch(() => {
    throw new ActionError("UPSTREAM_UNAVAILABLE", "The SODAX relay can't be read right now.");
  });
  const toDst = (packets.success && Array.isArray(packets.data) ? packets.data : []).filter(
    packet => String(packet?.dst_chain_id) === dstChainId,
  );
  const ran = toDst.flatMap(packet =>
    packet.status === "executed" && typeof packet.dst_tx_hash === "string" && TX_HASH.test(packet.dst_tx_hash)
      ? [packet.dst_tx_hash]
      : [],
  );
  // One deposit, one message: more than one is nothing this bridge can be told by.
  return {
    ranIn: ran.length === 1 ? ran[0] : undefined,
    onItsWay: toDst.some(packet => ON_ITS_WAY.has(packet.status)),
  };
}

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
