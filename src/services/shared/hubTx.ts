/**
 * What the hub transaction the relay ran for a deposit did with it, from its receipt. The services' rows say the relay
 * ran it, not that the hub wallet's calls after the deposit did: when they fail, the asset manager logs `HookFailed`
 * and the tokens stay in that wallet, where no swap or bridge goes on with them.
 */

import { HUB_CHAIN_KEY, hubConfig } from "@sodax/types";
import { sameHex as same } from "../../constants.js";
import { type EvmReceipt, getEvmReceipt, swapContractFor } from "../sodax.js";
import { TtlCache } from "../ttlCache.js";
import { chainRead } from "./chain.js";
import { ActionError } from "./errors.js";
import { toChain } from "./resolver.js";
import { HOOK_FAILED_TOPIC, INTENT_CREATED_TOPIC } from "./sentTx.js";
import { carries } from "./sources/bytes.js";

// A mined receipt never changes.
const receipts = new TtlCache(60 * 60 * 1000, 1_000);

/** Test only. */
export const clearHubReceipts = (): void => receipts.clear();

/** A hub transaction's receipt; one its node doesn't show yet is retried. */
async function receipt(hubTxHash: string): Promise<EvmReceipt> {
  const key = hubTxHash.toLowerCase();
  const kept = receipts.get<EvmReceipt>(key);
  if (kept) return kept;
  const hub = toChain(HUB_CHAIN_KEY);
  const read = await chainRead(hub, () => getEvmReceipt(HUB_CHAIN_KEY, hubTxHash));
  if (!read) throw new ActionError("CHAIN_UNAVAILABLE", `${hub.name}'s node doesn't show that hub transaction yet.`);
  receipts.set(key, read);
  return read;
}

/**
 * Whether the hub wallet's calls after the deposit failed. The relay runs one packet per hub transaction, so it is
 * that deposit's whichever wallet ran it: one sent from another address than prepared runs in that sender's.
 */
export async function hookFailedIn(hubTxHash: string): Promise<boolean> {
  const { logs } = await receipt(hubTxHash);
  return logs.some(
    log => same(log.address, hubConfig.addresses.assetManager) && same(log.topics[0] ?? "", HOOK_FAILED_TOPIC),
  );
}

/** Whether the hub transaction created the intent with that hash on the hub's intents contract. */
export async function createdIntentIn(hubTxHash: string, intentHash: string): Promise<boolean> {
  const { reverted, logs } = await receipt(hubTxHash);
  const intents = swapContractFor(HUB_CHAIN_KEY);
  const hash = intentHash.replace(/^0x/i, "").toLowerCase();
  return (
    !reverted &&
    intents !== undefined &&
    logs.some(
      log => same(log.address, intents) && same(log.topics[0] ?? "", INTENT_CREATED_TOPIC) && carries(log.data, hash),
    )
  );
}
