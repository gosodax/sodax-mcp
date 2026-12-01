/** A swap's source from the caller's quote, and whether a submitted swap can be cancelled: what track and cancel share. */

import { callerKeyHash } from "../requestContext.js";
import { sourceChainFor, unsupportedSource } from "../shared/chain.js";
import { ActionError } from "../shared/errors.js";
import { resolveChain, toChain } from "../shared/resolver.js";
import { pinnedSourceOf } from "../shared/sources/index.js";
import type { Source, SourceChain } from "../shared/sources/types.js";
import { hubIntentClosed } from "../sodax.js";
import { type ChainInfo, resolveChainKey } from "../sodaxApi.js";
import { getSwapCatalog } from "./catalog.js";
import { getCachedQuote } from "./quoteCache.js";
import type { SubmitTxStatus } from "./swapsApi.js";

/** The swap a track or cancel call is about. */
export type SwapRef = { txHash: string; chain: ChainInfo; quoteId?: string; intentHash?: string };

/** The source from the SDK config alone: a quoted chain stays trackable after the live catalog drops it. */
function pinnedSource(chain: ChainInfo): SourceChain {
  const source = pinnedSourceOf(chain.key);
  if (!source) throw unsupportedSource(chain, "swap", undefined, true);
  return source;
}

/**
 * The source from the caller's quote, or from `chain` without one. Quotes are bound to their creator's key.
 * A quote's source comes from the SDK config, not the live catalog: its deposit may already be on chain.
 */
export async function resolveSource(input: { quoteId?: string; chain?: string }): Promise<Source> {
  const cached = input.quoteId ? await getCachedQuote(input.quoteId, callerKeyHash()) : undefined;
  if (cached === "key_mismatch") {
    throw new ActionError("QUOTE_KEY_MISMATCH", "That quote was made with another SODAX API key.");
  }
  if (cached) {
    const chain = toChain(cached.srcChainKey);
    if (input.chain && !namesChain(input.chain, chain.key)) {
      throw new ActionError("QUOTE_MISMATCH", "That quote is for another source chain.", {
        details: { field: "quoteId" },
      });
    }
    return { chain, ...pinnedSource(chain), quote: cached };
  }
  if (!input.chain) {
    if (!input.quoteId) {
      throw new ActionError("QUOTE_NOT_FOUND", "Pass the quoteId or the source chain.", {
        details: { field: "chain" },
      });
    }
    // With the chain the tx is still checked, and a stranded deposit reported.
    throw new ActionError("QUOTE_NOT_FOUND", "That quote has expired, or was lost when this server restarted.", {
      nextStep: "Call again with the same arguments plus chain set to the swap's source chain key.",
      details: { field: "chain" },
    });
  }
  const catalog = await getSwapCatalog();
  const chain = resolveChain(catalog, input.chain, true);
  return { chain, ...sourceChainFor(catalog, chain, true) };
}

/** Whether `query` names the chain `chainKey`, as a name, ticker, key or EVM chain id, without the catalog. */
function namesChain(query: string, chainKey: string): boolean {
  return resolveChainKey(query, [chainKey]).key === chainKey;
}

export type NotCancellable = "not_submitted" | "solved" | "cancelled" | "refunding" | "not_on_hub_yet";

/**
 * Whether the hub is known to no longer hold the intent `createdIn` (a hub tx) created: filled or cancelled. Only a
 * guard against a pointless cancel or submit, so a failed read (logged as a chain read) answers `false`, as before it.
 */
export function intentClosed(hash: string, createdIn: string): Promise<boolean> {
  return hubIntentClosed(hash, createdIn).catch(() => false);
}

/**
 * Why a submitted swap can't be cancelled, or `undefined` if it can: only an intent on the hub that
 * isn't solved, cancelled or being refunded. A cancel and a fill exclude each other on chain.
 */
export function whyNotCancellable(row: SubmitTxStatus | null): NotCancellable | undefined {
  if (!row) return "not_submitted";
  if (row.status === "solved") return "solved";
  if (row.intentCancelled) return "cancelled";
  if (row.relayedForRefundAt) return "refunding";
  return row.result?.dstIntentTxHash ? undefined : "not_on_hub_yet";
}
