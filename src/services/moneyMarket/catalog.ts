/**
 * The money market catalog: the SDK's packaged `moneyMarketSupportedTokens`, each chain's tokens that have a reserve.
 * No API call, so only tokens this server's own SDK can build an action for are listed, and an SDK bump brings new
 * ones with no code change. Checked like the swap catalog (`parseCatalog`), so the resolver and balance reads take it.
 */

import { moneyMarketSupportedTokens, spokeChainConfig } from "@sodax/types";
import { type TokenCatalog, parseCatalog, withNatives } from "../shared/tokens.js";

let catalog: TokenCatalog | undefined;

export function getMoneyMarketCatalog(): TokenCatalog {
  catalog ??= withNatives(parseCatalog(moneyMarketSupportedTokens, spokeChainConfig, "moneyMarket"));
  return catalog;
}
