/**
 * The chain a swap or bridge starts from, shared by prepare, track and cancel: which chains can be a source, how a
 * source spells a tx hash, and the one way to read a chain (`chainRead`), which the balance tool uses too.
 */

import { logger } from "../logger.js";
import { type ChainInfo } from "../sodaxApi.js";
import { ActionError, type Product, nextStepOf } from "./errors.js";
import { catalogChains, chainOptions, isSource, toChain } from "./resolver.js";
import { pinnedSourceOf, sourceChainKeys } from "./sources/index.js";
import type { Source, SourceChain } from "./sources/types.js";
import { type TokenCatalog } from "./tokens.js";

/** The hub: its swap tx creates the intent itself, so nothing is relayed and an unsubmitted intent is refunded. */
export const isHubSource = (source: SourceChain) => source.kind === "hub";

/** A tx hash as the source chain spells it; one that can't be its chain's is refused before anything is asked. */
export function sourceTxHash(source: Source, value: string, product: Product, field = "txHash"): string {
  const { format, spell } = source.adapter.txHash;
  const txHash = spell(value.trim());
  if (txHash === undefined) {
    const refusal = (nextStep?: string) =>
      new ActionError("INVALID_TX_HASH", `That isn't a transaction hash on ${source.chain.name}.`, {
        nextStep,
        details: { field, format },
      });
    // A batch id is EVM's: a wallet that sent a batch reports both.
    throw source.adapter.family === "EVM"
      ? refusal(
          `${nextStepOf(refusal(), product)} From a batch, it's the transaction hash wallet_getCallsStatus reports, not the batch id.`,
        )
      : refusal();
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
  const nextStep = sent
    ? `No ${product} can start from ${chain.name}: ask the user which chain they sent the ${product} from${names && ` (one of ${names})`} and pass its key.`
    : names && `A ${product} can start only from ${names}: ask the user to ${product} from one of them.`;
  const field = sent ? "chain" : "fromChain";
  const plural = product === "bridge" ? "Bridges" : "Swaps";
  return new ActionError("UNSUPPORTED_SOURCE", `${plural} from ${chain.name} aren't supported here.`, {
    nextStep: nextStep || undefined,
    details: { field, ...(sources.length > 0 && { sourceChains: sources }) },
    hint: { options: chainOptions(sources, field) },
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

/** A failed read is `CHAIN_UNAVAILABLE`, carrying no RPC text. Its record is the read's own ("Chain read", sodax.ts). */
export async function chainRead<T>(chain: ChainInfo, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    throw new ActionError("CHAIN_UNAVAILABLE", `Couldn't read ${chain.name} right now.`);
  }
}
