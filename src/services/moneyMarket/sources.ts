/**
 * Where a money market action can start and pay out, as data: a family is on for an action once its step is built and
 * checked as far as a swap's from that family is, and the hub simulates its call list. The hub is an EVM source: there
 * the wallet router runs the calls in the user's own transaction, which reverts whole if any fails.
 */

import { ActionError } from "../shared/errors.js";
import { pickOr } from "../shared/recovery.js";
import { chainOptions, toChain } from "../shared/resolver.js";
import { pinnedSourceOf } from "../shared/sources/index.js";
import type { Source, SourceChain, SourceFamily } from "../shared/sources/types.js";
import { isHubChain, readsRateLimit } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { getMoneyMarketCatalog } from "./catalog.js";
import { MM_ACTIONS, type MmAction } from "./types.js";

/**
 * The actions each family's wallets can start. A Sui deposit calls the asset manager's upgraded package, which only
 * the chain names: a swap checks it against the Swaps API's own build, and a supply or a repay has no such build, so
 * both stay off there. A Sui message calls the packaged connection, which is checked.
 */
export const MM_SOURCE_ACTIONS: Record<SourceFamily, readonly MmAction[]> = {
  EVM: MM_ACTIONS,
  NEAR: MM_ACTIONS,
  STELLAR: MM_ACTIONS,
  SUI: ["withdraw", "borrow"],
  SOLANA: MM_ACTIONS,
  INJECTIVE: MM_ACTIONS,
};

const startsHere = (source: SourceChain, action: MmAction) => MM_SOURCE_ACTIONS[source.adapter.family].includes(action);

/** The money market's chains whose pinned source passes `on`. */
function chainsWhere(on: (source: SourceChain) => boolean): ChainInfo[] {
  return Object.keys(getMoneyMarketCatalog().tokens)
    .filter(chainKey => {
      const source = pinnedSourceOf(chainKey);
      return source !== undefined && on(source);
    })
    .map(toChain);
}

// `held`: a position on the chain can be acted on here, so a repay from another chain can name it.
const EXPLAIN: Record<MmAction, (names: string, chain: string, held: boolean) => string> = {
  supply: names => `A supply can start only from ${names}.`,
  repay: (names, chain, held) =>
    held
      ? `A repay can start only from ${names}: one from there pays a position on ${chain} that names it as toChain and its address as toAddress.`
      : `A repay can start only from ${names}, and a position on ${chain} can't be repaid here yet.`,
  withdraw: (_, chain) =>
    `A withdraw acts on the position of the chain it is signed on, and these tools can't sign one on ${chain} yet.`,
  borrow: (_, chain) =>
    `A borrow acts on the position of the chain it is signed on, and these tools can't sign one on ${chain} yet.`,
};

/**
 * Only a supply is offered another chain to pick: a withdraw or a borrow acts on the position of the chain it is
 * signed on, and a repay from another chain needs a wallet there as well as the position's own chain and address.
 */
function unsupported(chain: ChainInfo, action: MmAction): ActionError {
  const sources = chainsWhere(source => startsHere(source, action));
  const names = sources.map(({ name }) => name).join(", ");
  const supply = action === "supply";
  const held = holdsPositions(chain.key);
  return new ActionError("UNSUPPORTED_SOURCE", `A ${action} can't start from ${chain.name} here yet.`, {
    ...(names && { explain: EXPLAIN[action](names, chain.name, held) }),
    details: { field: "chain", ...(sources.length > 0 && { sourceChains: sources }) },
    ...(supply && { recovery: pickOr("chain", chainOptions(sources, "chain")) }),
  });
}

/**
 * Refuses a source chain no `action` starts from yet (`UNSUPPORTED_SOURCE`), naming the chains one does start from.
 */
export function checkMmSource(source: Source, action: MmAction): void {
  if (!startsHere(source, action)) throw unsupported(source.chain, action);
}

/** The source `action` starts from on `chain`, pinned from the SDK config, or the same refusal. */
export function mmSourceFor(chain: ChainInfo, action: MmAction): Source {
  const pinned = pinnedSourceOf(chain.key);
  if (!pinned) throw unsupported(chain, action);
  const source = { ...pinned, chain };
  checkMmSource(source, action);
  return source;
}

/**
 * The chains a supply or a repay can go to the position of: those a withdraw starts from here, so these tools can
 * take back out what they put in.
 */
export const positionChains = (): ChainInfo[] => chainsWhere(source => startsHere(source, "withdraw"));

/** Whether a position on the chain can be acted on here: one of `positionChains`. */
export const holdsPositions = (chainKey: string): boolean => positionChains().some(({ key }) => key === chainKey);

/** The keys of the chains a supply starts from here. */
export const supplyChains = (): string[] => chainsWhere(source => startsHere(source, "supply")).map(({ key }) => key);

/**
 * The keys of the chains a withdraw or a borrow can pay out to: those of a family a source is pinned for, the hub
 * included. The vault's share is read for each; the rate limit only where `rateLimitReadable`.
 */
export function payoutChains(): string[] {
  return chainsWhere(() => true).map(({ key }) => key);
}

/**
 * Whether nothing about a chain's rate limit goes unread here: an EVM spoke's and NEAR's are read (`readsRateLimit`),
 * and the hub, which pays out in its own transaction, has none. Elsewhere a payout goes unchecked against it.
 */
export const rateLimitReadable = (chainKey: string): boolean => isHubChain(chainKey) || readsRateLimit(chainKey);
