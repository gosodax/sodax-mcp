/**
 * The last hop of anything the hub pays out to another chain (a bridge, a money market withdraw or borrow): whether
 * the relay delivered the hub transaction's packet there. Asked of the relay alone; the destination chain isn't read.
 */

import { getRelayTransactionPackets } from "../relay.js";
import { bounded, intentChainId, isHubChain } from "../sodax.js";
import { TtlCache } from "../ttlCache.js";
import { HUB_RELAY_ID } from "./sourceTx.js";
import { type FollowState, RETRY_AFTER_SEC, executedOnSend } from "./states.js";

/** How long the hub's packet to the destination chain is waited for, from the first call that saw the hub run. */
export const LAST_HOP_WAIT_MS = 3 * 60 * 1000;
const PACKET_READ_MS = 8_000;
const TX_HASH = /^[A-Za-z0-9:_-]{1,128}$/;
// When this server first saw the hub run a record. Kept here, not on the record: a restart only waits again.
const hubRanSince = new TtlCache(60 * 60 * 1000, 10_000);

/** Test only. */
export const clearLastHopMemo = (): void => hubRanSince.clear();

/** What is paid out: the record's id, and the chain the hub sends it to. */
export interface PaidOut {
  id: string;
  dstChainKey: string;
}

/**
 * A payout the hub ran for another chain: whether the relay delivered the hub transaction's packet there, asked of
 * the relay. A hub transaction whose calls failed sends no packet, so only an executed one is the arrival; until
 * then it is on its way, asked again for `LAST_HOP_WAIT_MS`. To Sonic the hub pays in that same transaction,
 * which nothing here reads; where a delivered packet only says the relay sent the transaction, there is nothing to ask.
 */
export async function arrival({ id, dstChainKey }: PaidOut, state: FollowState, now: number): Promise<FollowState> {
  if (state.status !== "delivered" || state.arrival === "confirmed" || !state.hubTxHash) return state;
  const dstChainId = intentChainId(dstChainKey);
  if (!dstChainId || isHubChain(dstChainKey) || executedOnSend(dstChainKey)) return state;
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
  const since = hubRanSince.get<number>(id) ?? now;
  hubRanSince.set(id, since);
  return now - since < LAST_HOP_WAIT_MS ? { ...state, retryAfterSec: RETRY_AFTER_SEC } : state;
}
