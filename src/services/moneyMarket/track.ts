/**
 * `sodax_mm_submit_and_track`: where a sent money market action is. No backend row exists for one, so the relay's
 * packet for the transaction is its status and the relay's own submit its submit (`follow.ts`). The packet also says
 * whose it is (`packetIsOf`): the only tie between a record and a transaction no chain read shows here, as from every
 * family but EVM. `executed` is not the end: the hub receipt must carry the pool's event for the user's hub wallet, and
 * a payout then waits for its last hop. From Sonic the transaction is the hub's own: no packet goes to the hub, its
 * receipt is read at once (`ran`), and a payout to another chain is handed to the relay from there.
 */

import { keccak_256 } from "@noble/hashes/sha3";
import { HUB_CHAIN_KEY, hubConfig } from "@sodax/types";
import { EVM_TX_HASH_PATTERN } from "../../constants.js";
import type { RelayPacketData } from "../../types.js";
import { logger } from "../logger.js";
import { getRelayTransactionPackets, submitRelayTx } from "../relay.js";
import { alertOperator } from "../shared/alerts.js";
import { chainRead, sourceChainFor, sourceTxHash } from "../shared/chain.js";
import { ActionError } from "../shared/errors.js";
import { type Followed, type Sent, follow, followWaiting, once } from "../shared/follow.js";
import { arrival } from "../shared/lastHop.js";
import { toChain } from "../shared/resolver.js";
import { markOf } from "../shared/sentTx.js";
import { HUB_RELAY_ID } from "../shared/sourceTx.js";
import type { Source } from "../shared/sources/types.js";
import { type FollowState, RETRY_AFTER_SEC } from "../shared/states.js";
import { findToken } from "../shared/tokens.js";
import { formatUnits } from "../shared/units.js";
import { encodeRecipient, getEvmReceipt, hubBalances, intentChainId, isHubChain, packagedToken } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { TtlCache } from "../ttlCache.js";
import { getMoneyMarketCatalog } from "./catalog.js";
import { hasPoolEvent } from "./events.js";
import { MM_WAIT_MS, mmRecords } from "./records.js";
import type { MmAction, MmRecord } from "./types.js";

export type MmTrackInput = { txHash: string; actionId: string };

export interface MmRef {
  txHash: string;
  actionId: string;
  /** From the record, once it is found. */
  action?: MmAction;
  chain?: ChainInfo;
  /** Where a withdraw or a borrow pays out, from its record. */
  toChain?: ChainInfo;
  /** A supply or a repay for another position than the sender's own: whose, and on which chain. */
  position?: { chain: ChainInfo; address: string };
  /** The action on SodaxScan, which finds it by the transaction once it has indexed it. */
  sodaxScanUrl?: string;
  /**
   * With `needs_support / hub_refused` on a supply or a repay: what the hub wallet holds of the asset the deposit
   * minted, in token units, when it could be read. It stays there until someone moves it.
   */
  stranded?: { amount: string; symbol: string; hubWallet: string };
}

export type MmTrack = MmRef & FollowState;

// SodaxScan looks the hash up itself (source, hub or destination transaction): no read from here.
const SODAX_SCAN_SEARCH = "https://sodaxscan.com/messages/search?value=";

// The relay's 404 for a transaction it has no packet of yet; a chain id it doesn't serve is a 400 that says so.
const NO_PACKET = /not found/i;

// Each record's hub transaction, once its receipt showed the pool's event: a receipt doesn't change, so a payout
// waiting for its last hop doesn't read it again for an hour.
const poolRan = new TtlCache(60 * 60 * 1000, 10_000);
// Sonic transactions the relay has for their payout's last hop: spares it the reads once it does.
const relayedFromHub = new TtlCache(60 * 60 * 1000, 10_000);

/** Test only. */
export const clearPoolRanMemo = (): void => {
  poolRan.clear();
  relayedFromHub.clear();
};

const relayDown = () => new ActionError("UPSTREAM_UNAVAILABLE", "The SODAX relay can't be reached right now.");

/** The relay's own answer, or `UPSTREAM_UNAVAILABLE` carrying none of its text. */
async function relay<T extends { success: boolean }>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch {
    throw relayDown();
  }
}

/** The relay's packets of a transaction: none where it has none yet, `UPSTREAM_UNAVAILABLE` where it can't say. */
async function packetsOf(chainId: string, txHash: string, chainKey: string): Promise<RelayPacketData[]> {
  const answer = await relay(() => getRelayTransactionPackets({ chain_id: chainId, tx_hash: txHash }));
  if (answer.success) return Array.isArray(answer.data) ? answer.data : [];
  if (NO_PACKET.test(answer.message)) return [];
  logger.warn({ "chain.key": chainKey, "tx.hash": txHash }, "The relay refused a packet read");
  throw relayDown();
}

/** The source chain's id as the relay names it: every source is in the packaged config. */
function relayIdOf(source: Source): string {
  const id = intentChainId(source.chain.key);
  if (!id) throw new ActionError("INTERNAL", `The relay has no id for ${source.chain.name}.`, { retryable: false });
  return id;
}

const HUB_ASSET_MANAGER = hubConfig.addresses.assetManager.toLowerCase().slice(2);
const bare = (hex: string) => hex.toLowerCase().replace(/^0x/, "");

/**
 * Whether a packet to the hub is the record's own, from what the packet says in plain hex. A withdraw's or a borrow's
 * goes to the hub wallet with the call list as its payload; a supply's or a repay's goes to the hub's asset manager,
 * its payload wrapping the hub wallet and the call list. Where a chain's messages carry a payload's keccak only
 * (Solana), the hash stands for the list. `undefined`: the packet doesn't say, and the transaction is read instead.
 */
export function packetIsOf(record: MmRecord, commitsHash: boolean, packet: RelayPacketData): boolean | undefined {
  if (typeof packet.dst_address !== "string" || typeof packet.payload !== "string" || !packet.payload) return undefined;
  const [to, payload, hubWallet, own] = [
    packet.dst_address,
    packet.payload,
    record.hubWallet,
    record.relayData.payload,
  ].map(bare);
  const list = commitsHash ? Buffer.from(keccak_256(Buffer.from(own, "hex"))).toString("hex") : own;
  if (record.action === "withdraw" || record.action === "borrow") {
    if (to !== hubWallet || payload !== list) return false;
    // The sender as the hub derives a wallet from it, or as its chain writes it (a NEAR account, a bech32 address).
    const sender = typeof packet.src_address === "string" ? bare(packet.src_address) : undefined;
    const known = [encodeRecipient(record.srcChainKey, record.srcAddress) ?? "", record.srcAddress].map(bare);
    return sender !== undefined && known.includes(sender) ? true : undefined;
  }
  return to === HUB_ASSET_MANAGER && payload.includes(hubWallet) && payload.includes(list);
}

const relaying = (hubTxHash?: string): FollowState => ({
  status: "in_progress",
  stage: "relaying",
  ...(hubTxHash && { hubTxHash }),
  retryAfterSec: RETRY_AFTER_SEC,
});

const FROM_SPOKE: Followed<MmRecord, RelayPacketData> = {
  product: "moneyMarket",
  records: mmRecords,
  // The transaction's packet to the hub. A deposit sends one; anything it sends elsewhere is not the action.
  async status({ source, txHash }) {
    const packets = await packetsOf(relayIdOf(source), txHash, source.chain.key);
    return packets.find(packet => String(packet.dst_chain_id) === HUB_RELAY_ID.toString()) ?? null;
  },
  async submit({ record, source, txHash }) {
    const answer = await relay(() =>
      submitRelayTx({
        chain_id: relayIdOf(source),
        tx_hash: txHash,
        // Where the message carries the payload's hash only, the relay takes the payload with the transaction.
        ...(source.adapter.commitsHash && { data: record.relayData }),
      }),
    );
    const fields = { "chain.key": source.chain.key, "record.id": record.id, "tx.hash": txHash };
    if (!answer.success) {
      // Why isn't told apart here, so it is tried again until the wait ends with a person. An EVM transaction was read
      // on its chain as this record's; another family's wasn't, and a wrong hash ends there too.
      logger.warn(fields, "The relay didn't take a money market transaction");
      throw relayDown();
    }
    logger.info(fields, "Submitted a money market transaction to the relay");
  },
  mark: ({ record, source }) => markOf(source, record.relayData.payload, record.hubCalldata),
  belongs: ({ record, source }, packet) => packetIsOf(record, source.adapter.commitsHash, packet),
  toState: (sent, packet, now) => (packet.status === "executed" ? hubRan(sent, hubTxOf(packet), now) : relaying()),
  waitUntil: (_record, trackedSince) => trackedSince + MM_WAIT_MS,
};

// From Sonic the transaction is the hub's own: no packet goes to the hub, and its own receipt says what ran.
const FROM_HUB: Followed<MmRecord, RelayPacketData> = {
  ...FROM_SPOKE,
  status: async () => null,
  ran: (sent, now) => hubRan(sent, sent.txHash, now),
};

/** The hub transaction an executed packet names. */
function hubTxOf(packet: RelayPacketData): string {
  const hubTxHash = packet.dst_tx_hash;
  if (typeof hubTxHash !== "string" || !EVM_TX_HASH_PATTERN.test(hubTxHash)) throw relayDown();
  return hubTxHash;
}

/**
 * What the hub did, from the receipt of its transaction (from Sonic, the wallet's own): the relay calls a packet
 * executed for any hub transaction that succeeded, whether or not the pool did the action. With the pool's event a
 * supply or a repay is done, and a withdraw or a borrow is paid out: on the hub in that same transaction, elsewhere
 * through the last hop.
 */
async function hubRan(sent: Sent<MmRecord>, hubTxHash: string, now: number): Promise<FollowState> {
  const { record, source, txHash } = sent;
  if (poolRan.get<string>(record.id) !== hubTxHash) {
    const receipt = await chainRead(toChain(HUB_CHAIN_KEY), () => getEvmReceipt(HUB_CHAIN_KEY, hubTxHash));
    // The relay saw the hub transaction before this server's node did.
    if (!receipt) return relaying(hubTxHash);
    // Another position's own hub wallet is what the pool's event names; the sender's ran the calls.
    if (!hasPoolEvent(receipt, record.action, record.position?.hubWallet ?? record.hubWallet)) {
      logger.warn(
        { "chain.key": source.chain.key, "record.id": record.id, "tx.hash": txHash, "hub.tx.hash": hubTxHash },
        `The hub ran a money market ${record.action} without the pool's event`,
      );
      const alerted = await alertOperator("hub_refused", {
        product: "moneyMarket",
        chainKey: source.chain.key,
        txHash,
        id: record.id,
        reason: `no pool event for the ${record.action}`,
      });
      return { status: "needs_support", reason: "hub_refused", alerted };
    }
    poolRan.set(record.id, hubTxHash);
  }
  if (record.action === "supply" || record.action === "repay") {
    return { status: "delivered", arrival: "confirmed", hubTxHash };
  }
  const dstChainKey = record.dstChainKey ?? record.srcChainKey;
  if (isHubChain(dstChainKey)) return { status: "delivered", arrival: "confirmed", hubTxHash, dstTxHash: hubTxHash };
  if (source.kind === "hub") await relayFromHub(sent);
  return arrival({ id: record.id, dstChainKey }, { status: "delivered", arrival: "final_hop", hubTxHash }, now);
}

/**
 * A payout from a Sonic transaction to another chain: the relay carries its message there once it is handed the
 * transaction, as the SDK hands it. As from a spoke, it is handed over only while the relay has no packet of it, so a
 * restart doesn't hand it over twice. A refusal is tried again, until the wait ends with a person.
 */
async function relayFromHub(sent: Sent<MmRecord>): Promise<void> {
  const key = `${sent.record.id}:${sent.txHash}`;
  if (relayedFromHub.get<true>(key)) return;
  try {
    const packets = await packetsOf(HUB_RELAY_ID.toString(), sent.txHash, sent.source.chain.key);
    if (packets.length === 0) await FROM_HUB.submit(sent);
  } catch (error) {
    if (!(error instanceof ActionError && error.code === "UPSTREAM_UNAVAILABLE")) throw error;
    // The pool's part is done and the hand-over isn't: said so, and made by the next call.
    throw new ActionError(
      "UPSTREAM_UNAVAILABLE",
      `The lending pool did the ${sent.record.action} on the SODAX hub; its payout waits to be handed to the SODAX relay, which can't be reached right now.`,
    );
  }
  relayedFromHub.set(key, true);
}

/**
 * What the hub wallet holds of the token a refused supply or repay minted there, when it can be read. The hub's
 * asset for a chain's token counts in that token's own base units.
 */
async function strandedOf(record: MmRecord): Promise<MmRef["stranded"]> {
  const token = packagedToken(record.srcChainKey, record.token);
  const symbol = findToken(getMoneyMarketCatalog(), record.srcChainKey, record.token)?.symbol;
  if (!token || !symbol) return undefined;
  const balance = await hubBalances([record.hubWallet], [token.hubAsset])
    .then(([row]) => row?.[0])
    .catch(() => undefined);
  if (typeof balance !== "bigint") return undefined;
  return { amount: formatUnits(balance, token.decimals), symbol, hubWallet: record.hubWallet };
}

function sourceOf(record: MmRecord): Source {
  const chain = toChain(record.srcChainKey);
  return { ...sourceChainFor(getMoneyMarketCatalog(), chain, true), chain };
}

/** One look at a sent action: submits it to the relay the first time, then reports where it is. */
export async function trackMoneyMarket({ txHash: named, actionId }: MmTrackInput): Promise<MmTrack> {
  const record = await mmRecords.get(actionId);
  if (record === "key_mismatch") {
    throw new ActionError("QUOTE_KEY_MISMATCH", "That money market action was prepared with another SODAX API key.");
  }
  if (!record) return { txHash: named.trim(), actionId, status: "not_found" };
  const source = sourceOf(record);
  const txHash = sourceTxHash(source, named, "moneyMarket");
  const base: MmRef = {
    txHash,
    actionId,
    action: record.action,
    chain: source.chain,
    ...(record.dstChainKey && { toChain: toChain(record.dstChainKey) }),
    ...(record.position && {
      position: { chain: toChain(record.position.chainKey), address: record.position.address },
    }),
    sodaxScanUrl: `${SODAX_SCAN_SEARCH}${encodeURIComponent(txHash)}`,
  };
  return once([actionId, txHash], async () => {
    const state = await follow(source.kind === "hub" ? FROM_HUB : FROM_SPOKE, { record, source, txHash });
    const refusedIn =
      state.status === "needs_support" &&
      state.reason === "hub_refused" &&
      (record.action === "supply" || record.action === "repay");
    const stranded = refusedIn ? await strandedOf(record) : undefined;
    return { ...base, ...state, ...(stranded && { stranded }) };
  });
}

/** `trackMoneyMarket`, waiting within the call while it is still on its way (`followWaiting`). */
export const trackMoneyMarketWaiting = (input: MmTrackInput): Promise<MmTrack> =>
  followWaiting(() => trackMoneyMarket(input));
