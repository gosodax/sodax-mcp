/**
 * The chains a swap can start from, each with its adapter, pinned from the SDK's packaged config: plain data, so
 * the chain support tool answers the same without the SDK loaded.
 */

import { spokeChainConfig } from "@sodax/types";
import { connectionFor, evmChainIdFor, isHubChain, swapContractFor } from "../../sodax.js";
import { EVM_SPOKE, HUB } from "./evm.js";
import { INJECTIVE } from "./injective.js";
import { NEAR } from "./near.js";
import { SOLANA } from "./solana.js";
import { STELLAR } from "./stellar.js";
import { SUI } from "./sui.js";
import { NON_EVM_SOURCE_TYPES, type NonEvmSourceType, type SourceAdapter, type SourceChain } from "./types.js";

const NON_EVM: Record<NonEvmSourceType, SourceAdapter> = { NEAR, STELLAR, SUI, SOLANA, INJECTIVE };

type ChainConfig = { chain?: { type?: unknown }; addresses?: { assetManager?: unknown; connection?: unknown } };
const chainConfigs = spokeChainConfig as Record<string, ChainConfig | undefined>;

const isNonEvmSourceType = (type: unknown): type is NonEvmSourceType =>
  NON_EVM_SOURCE_TYPES.includes(type as NonEvmSourceType);

const CHAINS_OF_TYPE = new Map<unknown, number>();
for (const config of Object.values(chainConfigs)) {
  const type = config?.chain?.type;
  CHAINS_OF_TYPE.set(type, (CHAINS_OF_TYPE.get(type) ?? 0) + 1);
}

/**
 * A chain's source, if a swap can start there: the hub (its intents contract takes the intent) or a spoke of any
 * family (its `connection` carries the deposit to the hub).
 */
export function pinnedSourceOf(chainKey: string): SourceChain | undefined {
  const type = chainConfigs[chainKey]?.chain?.type;
  if (isNonEvmSourceType(type)) {
    // An adapter builds through the SDK's one service for its family: a second chain of a family isn't built right yet.
    if (CHAINS_OF_TYPE.get(type) !== 1) return undefined;
    const { assetManager, connection } = chainConfigs[chainKey]?.addresses ?? {};
    if (typeof assetManager !== "string" || typeof connection !== "string" || !assetManager || !connection) {
      return undefined;
    }
    return { kind: "spoke", adapter: NON_EVM[type], swapContract: assetManager, connection };
  }
  const chainId = evmChainIdFor(chainKey);
  const swapContract = swapContractFor(chainKey);
  if (chainId === undefined || !swapContract) return undefined;
  if (isHubChain(chainKey)) return { kind: "hub", adapter: HUB, swapContract, chainId };
  const connection = connectionFor(chainKey);
  if (!connection) return undefined;
  return { kind: "spoke", adapter: EVM_SPOKE, swapContract, chainId, connection };
}

/** Every chain a swap can start from (`pinnedSourceOf`), by key. */
export const sourceChainKeys = () =>
  Object.keys(chainConfigs).filter(chainKey => pinnedSourceOf(chainKey) !== undefined);
