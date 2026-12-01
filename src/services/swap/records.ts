/** What a prepared swap keeps for its track and cancel calls: the intent and relay data submit-tx takes back. */

import { ActionError } from "../shared/errors.js";
import { Records, type StoredRecord } from "../shared/recordStore.js";
import { toChain } from "../shared/resolver.js";
import { pinnedSourceOf } from "../shared/sources/index.js";
import type { Source } from "../shared/sources/types.js";
import type { BuiltIntent } from "./swapsApi.js";

export interface SwapRecord extends StoredRecord {
  srcChainKey: string;
  dstChainKey: string;
  srcAddress: string;
  intent: BuiltIntent["intent"];
  relayData: BuiltIntent["relayData"];
  /** The least the recipient gets, as track reports it once the swap is filled. */
  minimumReceived: { amount: string; symbol: string; chainName: string };
}

export const swapRecords = new Records<SwapRecord>("swap");

/** The caller's quote while it's kept; another key's is refused. */
export async function swapRecord(quoteId: string): Promise<SwapRecord | undefined> {
  const record = await swapRecords.get(quoteId);
  if (record === "key_mismatch") {
    throw new ActionError("QUOTE_KEY_MISMATCH", "That quote was made with another SODAX API key.");
  }
  return record;
}

/** A quote's source chain, from the SDK's config: its deposit may be on chain whatever the live catalog says now. */
export function sourceOf(record: Pick<SwapRecord, "srcChainKey">): Source {
  const chain = toChain(record.srcChainKey);
  const source = pinnedSourceOf(chain.key);
  if (!source)
    throw new ActionError("INTERNAL", "A kept quote names a chain no swap starts from.", { retryable: false });
  return { ...source, chain };
}
