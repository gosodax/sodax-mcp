/**
 * What a prepared intent keeps for its track and cancel calls: the intent and relay data submit-tx takes back. A swap
 * and a vault deposit or withdraw keep the same record, each product in its own store (`IntentFlow.records`).
 */

import { intentChainId } from "../../sodax.js";
import { ActionError } from "../errors.js";
import type { Records, StoredRecord } from "../recordStore.js";
import { toChain } from "../resolver.js";
import { pinnedSourceOf } from "../sources/index.js";
import type { Source } from "../sources/types.js";
import type { BuiltIntent } from "./types.js";

/** A vault deposit or withdraw, as the leverage-yield API's submit-tx names it. */
export const INTENT_OPERATIONS = ["deposit", "withdraw"] as const;
export type IntentOperation = (typeof INTENT_OPERATIONS)[number];

export interface IntentRecord extends StoredRecord {
  /** The chain the user's wallet signs on, and its address there: what submit-tx, the relay and a cancel key on. */
  srcChainKey: string;
  dstChainKey: string;
  srcAddress: string;
  intent: BuiltIntent["intent"];
  relayData: BuiltIntent["relayData"];
  /** The least the recipient gets, as track reports it once the intent is filled. */
  minimumReceived: { amount: string; symbol: string; chainName: string };
  /** A vault deposit or withdraw, as the leverage-yield API's submit-tx names it; a swap has none. */
  operation?: IntentOperation;
  /** The vault a deposit or withdraw is for, by its share token's address. */
  vault?: string;
}

/** The caller's record while it's kept; another key's is refused. */
export async function intentRecord<T extends IntentRecord>(
  records: Records<T>,
  quoteId: string,
): Promise<T | undefined> {
  const record = await records.get(quoteId);
  if (record === "key_mismatch") {
    throw new ActionError("QUOTE_KEY_MISMATCH", "That quote was made with another SODAX API key.");
  }
  return record;
}

/** A record's source chain, from the SDK's config: its transaction may be on chain whatever the live catalog says now. */
export function sourceOf(record: Pick<IntentRecord, "srcChainKey">): Source {
  const chain = toChain(record.srcChainKey);
  const source = pinnedSourceOf(chain.key);
  if (!source)
    throw new ActionError("INTERNAL", "A kept quote names a chain no swap starts from.", { retryable: false });
  return { ...source, chain };
}

/**
 * The relay id of the chain the user's wallet signed on. Not the intent's `srcChain`: a vault withdraw's intent starts
 * on the hub, from the user's hub wallet, while the wallet signs its message on the chain it deposited from.
 */
export function relayIdOf(record: Pick<IntentRecord, "srcChainKey">): string {
  const id = intentChainId(record.srcChainKey);
  if (id === undefined) {
    throw new ActionError("INTERNAL", "A kept quote names a chain the relay doesn't know.", { retryable: false });
  }
  return id;
}
