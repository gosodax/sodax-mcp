/**
 * The chain a swap or bridge starts from, shared by prepare, track and cancel: which chains can be a source, how a
 * source spells a tx hash, and the one way to read a chain (`chainRead`), which the balance tool uses too.
 */

import { logger } from "../logger.js";
import { type ChainInfo } from "../sodaxApi.js";
import { ActionError, NOUN, type Product, SOURCE_WORDS } from "./errors.js";
import { ask, pickOr } from "./recovery.js";
import { catalogChains, chainOptions, isSource, toChain } from "./resolver.js";
import { pinnedSourceOf, sourceChainKeys } from "./sources/index.js";
import type { Source, SourceChain } from "./sources/types.js";
import { type CatalogChain, type TokenCatalog } from "./tokens.js";

/** The hub: its swap tx creates the intent itself, so nothing is relayed and an unsubmitted intent is refunded. */
export const isHubSource = (source: SourceChain) => source.kind === "hub";

/** A tx hash as the source chain spells it; one that can't be its chain's is refused before anything is asked. */
export function sourceTxHash(source: Source, value: string, product: Product, field = "txHash"): string {
  const { format, spell } = source.adapter.txHash;
  const txHash = spell(value.trim());
  if (txHash === undefined) {
    throw new ActionError("INVALID_TX_HASH", `That isn't a transaction hash on ${source.chain.name}.`, {
      // A batch id is EVM's: a wallet that sent a batch reports both.
      explain:
        source.adapter.family === "EVM"
          ? `The ${NOUN[product]}'s is as the wallet shows it (error.format). From a batch, it's the transaction hash wallet_getCallsStatus reports, not the batch id.`
          : `The ${NOUN[product]}'s is as the wallet shows it (error.format).`,
      details: { field, format },
      recovery: ask({ name: field, format }),
    });
  }
  return txHash;
}

/**
 * A chain a swap can start from (`pinnedSourceOf`), of the family the live catalog says. Pinned from the SDK
 * config, so a deposit already sent is followed whatever the live config says; the quote refuses a live chain id
 * that disagrees.
 */
export function sourceChainFor(catalog: TokenCatalog, chain: ChainInfo, sent = false): SourceChain {
  const source = pinnedSourceOf(chain.key);
  if (!source || !isSource(catalog, chain.key))
    throw unsupportedSource(chain, catalog.product, catalogChains(catalog, true), sent);
  return source;
}

/** The source a kept record was sent from, by the catalog it was prepared from (`sourceChainFor`, sent). */
export function keptSourceOf(catalog: TokenCatalog, chainKey: string): Source {
  const chain = toChain(chainKey);
  return { ...sourceChainFor(catalog, chain, true), chain };
}

/**
 * Names the chains a swap can start from, so the agent needn't try each: a quote asks the user to pick
 * one, a swap already sent was sent from one of them. Without the live catalog, the SDK config's.
 */
function unsupportedSource(
  chain: ChainInfo,
  product: Product,
  sources: ChainInfo[] = sourceChainKeys().map(toChain),
  sent = false,
): ActionError {
  const names = sources.map(({ name }) => name).join(", ");
  const field = sent ? "chain" : "fromChain";
  const { many, one } = SOURCE_WORDS[product];
  return new ActionError("UNSUPPORTED_SOURCE", `${many} from ${chain.name} aren't supported here.`, {
    ...(names && {
      explain: sent ? `A ${one} here was sent from one of ${names}.` : `A ${one} can start only from ${names}.`,
    }),
    details: { field, ...(sources.length > 0 && { sourceChains: sources }) },
    // Before a send, another chain to start from; after one, the track tools take no chain to change.
    recovery: sent ? { kind: "end" } : pickOr(field, chainOptions(sources, field)),
  });
}

/** The live config disagrees with the SDK's packaged one: a broken or compromised upstream. */
export function configDisagrees(chainKey: string, field: string, token?: string): ActionError {
  logger.error(
    { "chain.key": chainKey, field, "token.address": token },
    "The live SODAX config differs from the SDK's",
  );
  return new ActionError("SWAP_MISMATCH", "The SODAX config doesn't agree with the SDK's.", { details: { chainKey } });
}

/**
 * The live chain config must agree with the pinned swap contract and, on a spoke, connection: the SDK builds with the
 * pinned ones, and a deposit to a contract SODAX has moved from wouldn't be relayed.
 */
export function checkPinnedConfig(chainKey: string, live: CatalogChain, source: SourceChain): void {
  if (!agrees(live.swapContract, source.swapContract)) throw configDisagrees(chainKey, "swapContract");
  if (source.kind === "spoke" && !agrees(live.connection, source.connection)) {
    throw configDisagrees(chainKey, "connection");
  }
}

/** A live config address agrees with the pinned one: the same, or none given; one that isn't an address (`null`) never. */
const agrees = (live: string | null | undefined, pinned: string) =>
  live === undefined || (live !== null && sameConfigAddress(live, pinned));

/** One config address however it's spelled: each `0x` hex part (an EVM address, a Sui id) in any case, any padding. */
function sameConfigAddress(a: string, b: string): boolean {
  const spelling = (address: string) =>
    address
      .split("::")
      .map(part => (/^0x[0-9a-f]+$/i.test(part) ? `0x${BigInt(part).toString(16)}` : part))
      .join("::");
  return spelling(a) === spelling(b);
}

/**
 * A failed read is `CHAIN_UNAVAILABLE`, carrying no RPC text; a refusal the read itself made stands. Its record is the
 * read's own ("Chain read", sodax.ts).
 */
export async function chainRead<T>(chain: ChainInfo, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ActionError) throw error;
    throw new ActionError("CHAIN_UNAVAILABLE", `Couldn't read ${chain.name} right now.`, {
      details: { chainKey: chain.key },
    });
  }
}

/**
 * A chain that commits only its relay data's hash (Solana) leaves that data in the record alone, which a restart in
 * memory or a new record layout loses: logged at prepare, a transaction sent from it can still be relayed by hand
 * (`sodax_relay_submit_tx` takes it as `data`).
 */
export function logRelayData(
  source: SourceChain,
  fields: { "chain.key": string } & ({ "quote.id": string } | { "bridge.id": string } | { "action.id": string }),
  relayData: { address: string; payload: string },
): void {
  if (!source.adapter.commitsHash) return;
  logger.info(
    { ...fields, "relay.address": relayData.address, "relay.payload": relayData.payload },
    "Kept the relay data of a prepare whose chain commits only its hash",
  );
}
