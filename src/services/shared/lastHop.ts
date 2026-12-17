/**
 * The last hop of anything the hub pays out to another chain (a bridge, a money market withdraw or borrow): whether
 * the relay delivered the hub transaction's packet there. Asked of the relay alone; the destination chain isn't read.
 */

import { getRelayTransactionPackets } from "../relay.js";
import { bounded, intentChainId, isHubChain } from "../sodax.js";
import { TtlCache } from "../ttlCache.js";
import { ActionError } from "./errors.js";
import { HUB_RELAY_ID } from "./sourceTx.js";
import { type FollowState, RETRY_AFTER_SEC, executedOnSend } from "./states.js";

/** The hub's chain id, as the relay names it. */
export const HUB_ID = HUB_RELAY_ID.toString();

/** How long the hub's packet to the destination chain is waited for, from the first call that saw the hub run. */
export const LAST_HOP_WAIT_MS = 3 * 60 * 1000;
/** How long, from the same call, a relay that can't be read is waited for: it says nothing either way. */
export const LAST_HOP_UNREAD_MS = 15 * 60 * 1000;
const PACKET_READ_MS = 8_000;
const TX_HASH = /^[A-Za-z0-9:_-]{1,128}$/;
// When this server first saw the hub run a payout, by hub transaction: a second deposit under one record has its own.
// Kept here, not on the record: a restart only waits again.
const hubRanSince = new TtlCache(60 * 60 * 1000, 10_000);

/** Test only. */
export const clearLastHopMemo = (): void => hubRanSince.clear();

/** What is paid out: the chain the hub sends it to. */
export interface PaidOut {
  dstChainKey: string;
}

/**
 * A payout the hub ran for another chain: whether the relay delivered the hub transaction's packet there, asked of
 * the relay. Only an executed packet is the arrival (one whose calls failed is held); until then it is on its way,
 * asked again for `LAST_HOP_WAIT_MS`, or `LAST_HOP_UNREAD_MS` while the relay can't be read, after which that throws,
 * to be retried (and past the action's own wait, handed to a person). To Sonic the hub pays in that same transaction,
 * which nothing here reads; where a delivered packet only says the relay sent the transaction, there is nothing to ask.
 */
export async function arrival({ dstChainKey }: PaidOut, state: FollowState, now: number): Promise<FollowState> {
  if (state.status !== "delivered" || state.arrival === "confirmed" || !state.hubTxHash) return state;
  const dstChainId = intentChainId(dstChainKey);
  if (!dstChainId || isHubChain(dstChainKey) || executedOnSend(dstChainKey)) return state;
  const read = await packetTo(HUB_ID, state.hubTxHash, dstChainId).catch(() => undefined);
  if (read?.ranIn) return { ...state, arrival: "confirmed", dstTxHash: read.ranIn };
  const since = hubRanSince.get<number>(state.hubTxHash) ?? now;
  hubRanSince.set(state.hubTxHash, since);
  const waiting = { ...state, retryAfterSec: RETRY_AFTER_SEC };
  if (read) return now - since < LAST_HOP_WAIT_MS ? waiting : state;
  if (now - since < LAST_HOP_UNREAD_MS) return waiting;
  // Past its own wait an unread relay is said as one, never as a payout unseen: whether it arrived isn't known.
  throw new ActionError(
    "UPSTREAM_UNAVAILABLE",
    `The SODAX hub sent the payout on (hub transaction ${state.hubTxHash}), but the SODAX relay can't be read to tell whether it arrived.`,
  );
}

// The relay's states of a packet still to run. Any other is no packet on its way.
const ON_ITS_WAY = new Set(["pending", "validating", "executing"]);

/**
 * The relay's packet `txHash` sent from chain `chainId` to chain `dstChainId`: `ranIn`, the transaction on that chain
 * once it executed there, and `onItsWay` while one is still to run. A relay that can't be read throws, to be retried:
 * it says nothing either way.
 */
export async function packetTo(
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
  // One deposit, one message: more than one is nothing a payout can be told by.
  return {
    ranIn: ran.length === 1 ? ran[0] : undefined,
    onItsWay: toDst.some(packet => ON_ITS_WAY.has(packet.status)),
  };
}
