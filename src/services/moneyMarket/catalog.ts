/**
 * The money market catalog: the SDK's packaged `moneyMarketSupportedTokens`, each chain's tokens that have a reserve.
 * No API call, so only tokens this server's own SDK can build an action for are listed, and an SDK bump brings new
 * ones with no code change. Checked like the swap catalog (`parseCatalog`), so the resolver and balance reads take it.
 */

import { moneyMarketSupportedTokens, spokeChainConfig } from "@sodax/types";
import { type TokenCatalog, nativeToken, parseCatalog } from "../shared/tokens.js";

let catalog: TokenCatalog | undefined;

export function getMoneyMarketCatalog(): TokenCatalog {
  catalog ??= withNatives(parseCatalog(moneyMarketSupportedTokens, spokeChainConfig, "moneyMarket"));
  return catalog;
}

// The shape the packaged config has; only what's read is named.
const chains = spokeChainConfig as Record<string, { supportedTokens?: Record<string, unknown> }>;

/** The wallet pays gas in its chain's native token, a reserve or not. */
function withNatives(listed: TokenCatalog): TokenCatalog {
  const all = parseCatalog(
    Object.fromEntries(
      Object.keys(listed.tokens).map(chainKey => [chainKey, Object.values(chains[chainKey]?.supportedTokens ?? {})]),
    ),
    spokeChainConfig,
    "moneyMarket",
  );
  const natives = Object.fromEntries(
    Object.keys(listed.tokens).flatMap(chainKey => {
      const native = nativeToken(listed, chainKey) ? undefined : nativeToken(all, chainKey);
      return native ? [[chainKey, native]] : [];
    }),
  );
  return { ...listed, natives };
}
