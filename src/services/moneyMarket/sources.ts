/**
 * Where a money market action can start and pay out: every chain of the money market a source is pinned for takes all
 * four actions, its steps built by the SDK and checked as far as a swap's from that family is, and the hub simulates
 * its call list. The hub is an EVM source: there the wallet router runs the calls in the user's own transaction, which
 * reverts whole if any fails.
 */

import { ActionError } from "../shared/errors.js";
import { pickOr } from "../shared/recovery.js";
import { chainOptions, toChain } from "../shared/resolver.js";
import { pinnedSourceOf } from "../shared/sources/index.js";
import type { Source } from "../shared/sources/types.js";
import type { ChainInfo } from "../sodaxApi.js";
import { getMoneyMarketCatalog } from "./catalog.js";
import type { MmAction } from "./types.js";

/**
 * The money market's chains a source is pinned for, the hub included: where an action starts, a payout goes and a
 * supply or a repay can target a position. The vault's share is read for each; the rate limit only where
 * `rateLimitReadable`.
 */
export const mmChains = (): ChainInfo[] =>
  Object.keys(getMoneyMarketCatalog().tokens)
    .filter(chainKey => pinnedSourceOf(chainKey) !== undefined)
    .map(toChain);

/** One of `mmChains`: an action starts there, a payout goes there, and a position there is acted on. */
export const isMmChain = (chainKey: string): boolean => mmChains().some(({ key }) => key === chainKey);

/** The chains of `mmChains` other than EVM ones, as the tool texts name them. A test holds it to `mmChains`. */
export const MM_NON_EVM_CHAINS = "Solana, Sui, Stellar, NEAR or Injective";

const EXPLAIN: Record<MmAction, (names: string, chain: string) => string> = {
  supply: names => `A supply can start only from ${names}.`,
  repay: (names, chain) => `A repay can start only from ${names}, and a position on ${chain} can't be repaid here yet.`,
  withdraw: (_, chain) =>
    `A withdraw acts on the position of the chain it is signed on, and these tools can't sign one on ${chain} yet.`,
  borrow: (_, chain) =>
    `A borrow acts on the position of the chain it is signed on, and these tools can't sign one on ${chain} yet.`,
};

/**
 * The source `action` starts from on `chain`, pinned from the SDK config, or `UNSUPPORTED_SOURCE` naming the chains
 * one does start from. Only a supply is offered another chain to pick: a withdraw or a borrow acts on the position of
 * the chain it is signed on, and a repay from another chain needs a wallet there as well.
 */
export function mmSourceFor(chain: ChainInfo, action: MmAction): Source {
  const pinned = pinnedSourceOf(chain.key);
  if (pinned) return { ...pinned, chain };
  const sources = mmChains();
  const names = sources.map(({ name }) => name).join(", ");
  throw new ActionError("UNSUPPORTED_SOURCE", `A ${action} can't start from ${chain.name} here yet.`, {
    ...(names && { explain: EXPLAIN[action](names, chain.name) }),
    details: { field: "chain", ...(sources.length > 0 && { sourceChains: sources }) },
    ...(action === "supply" && { recovery: pickOr("chain", chainOptions(sources, "chain")) }),
  });
}

/**
 * Whether nothing about a chain's rate limit goes unread here: an EVM spoke's is read, and the hub, which pays out in
 * its own transaction, has none. Elsewhere a payout goes unchecked against it.
 */
export const rateLimitReadable = (chainKey: string): boolean => pinnedSourceOf(chainKey)?.adapter.family === "EVM";
