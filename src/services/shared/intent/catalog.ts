/**
 * The swap tokens and chains as the SODAX config lists them now, less those this server's SDK doesn't, cached: what an
 * intent (a swap, or a vault deposit or withdraw) can start from and end at.
 */

import { CACHE_DURATION_MS, SODAX_CONFIG_BASE_URL } from "../../../constants.js";
import { addRouteTemplates } from "../../http.js";
import { logger } from "../../logger.js";
import { getRequestContext, runWithRequestContext, withoutCredentials } from "../../requestContext.js";
import { packagedToken, sdkChainKeys } from "../../sodax.js";
import { getAllChainsConfigs } from "../../sodaxApi.js";
import { ActionError } from "../errors.js";
import { type TokenCatalog, parseCatalog } from "../tokens.js";
import { send } from "./api.js";

const SWAP_TOKENS = "/swap/tokens";

addRouteTemplates(SODAX_CONFIG_BASE_URL, [SWAP_TOKENS]);

// Token lists change rarely, so a catalog this old is still served while a refresh runs.
const STALE_LIMIT_MS = 30 * 60 * 1000;

// After a failed refresh, the stale catalog is served without asking upstream again for this long.
const RETRY_AFTER_FAILURE_MS = 30 * 1000;

let cached: { catalog: TokenCatalog; fetchedAt: number } | undefined;

let inFlight: Promise<TokenCatalog> | undefined;

let lastFailureAt = Number.NEGATIVE_INFINITY;

let generation = 0;

/**
 * Fresh for CACHE_DURATION_MS. After that, a catalog younger than STALE_LIMIT_MS is
 * returned at once while one refresh runs in the background (none for a while after
 * a failure), so a slow or failing upstream never holds up a call. Past that,
 * callers wait for the refresh.
 */
export function getSwapCatalog(): Promise<TokenCatalog> {
  const current = cached;
  const now = Date.now();
  const age = current ? now - current.fetchedAt : Number.POSITIVE_INFINITY;
  if (current && age < CACHE_DURATION_MS) return Promise.resolve(current.catalog);
  if (current && age < STALE_LIMIT_MS) {
    if (now - lastFailureAt >= RETRY_AFTER_FAILURE_MS) {
      inFlight ??= refreshCatalog();
      inFlight.catch(() => undefined); // logged in loadCatalog; the stale catalog stands
    }
    return Promise.resolve(current.catalog);
  }
  // A caller that waits on another request's refresh has no records of it: the link is this one.
  if (inFlight) logger.info({ "refresh.request.id": refreshRequestId }, "Waiting for the catalog refresh in flight");
  else inFlight = refreshCatalog();
  return inFlight;
}

let refreshRequestId: string | undefined;

function refreshCatalog(): Promise<TokenCatalog> {
  const startedIn = generation;
  refreshRequestId = getRequestContext().requestId;
  // Shared by every caller, so no caller's key: one bad key can't fail the load for the others. The id stays.
  return runWithRequestContext(withoutCredentials(), loadCatalog)
    .then(
      catalog => {
        if (startedIn === generation) cached = { catalog, fetchedAt: Date.now() };
        return catalog;
      },
      error => {
        if (startedIn === generation) lastFailureAt = Date.now();
        throw error;
      },
    )
    .finally(() => {
      if (startedIn === generation) inFlight = undefined;
    });
}

/** Seconds since the catalog was fetched, for the heartbeat; none before the first fetch. */
export function swapCatalogAgeSec(): number | undefined {
  return cached && Math.round((Date.now() - cached.fetchedAt) / 1000);
}

/** Make the next call refresh, while the current catalog still covers an outage. */
export function expireSwapCatalog(): void {
  if (cached) cached = { ...cached, fetchedAt: Math.min(cached.fetchedAt, Date.now() - CACHE_DURATION_MS) };
  lastFailureAt = Number.NEGATIVE_INFINITY;
}

/** Forget the catalog, including a load still in flight. */
export function clearSwapCatalogCache(): void {
  generation++;
  cached = undefined;
  inFlight = undefined;
  lastFailureAt = Number.NEGATIVE_INFINITY;
}

/**
 * The live catalog less what this server's SDK doesn't list: it can't check such a token's decimals or hub asset, nor
 * build on such a chain. A chain the SDK does list stays even with no token left, so a broken list still reads as
 * unavailable, not as a chain this server doesn't have.
 */
function onlySdkTokens(live: TokenCatalog): TokenCatalog {
  const tokens: TokenCatalog["tokens"] = {};
  const chains: TokenCatalog["chains"] = {};
  const leftOut: string[] = [];
  for (const [chainKey, list] of Object.entries(live.tokens)) {
    const kept = list.filter(token => packagedToken(chainKey, token.address));
    leftOut.push(...list.filter(token => !kept.includes(token)).map(({ symbol }) => `${chainKey} ${symbol}`));
    if (!sdkChainKeys.includes(chainKey)) continue;
    tokens[chainKey] = kept;
    if (live.chains[chainKey]) chains[chainKey] = live.chains[chainKey];
  }
  if (leftOut.length > 0) logger.warn({ tokens: leftOut }, "Left out swap tokens this server's SDK doesn't list");
  return { ...live, tokens, chains };
}

async function loadCatalog(): Promise<TokenCatalog> {
  try {
    // The token list, unchecked: parseCatalog checks it.
    const [rawTokens, rawConfigs] = await Promise.all([
      send(SODAX_CONFIG_BASE_URL, SWAP_TOKENS, undefined),
      getAllChainsConfigs(),
    ]);
    const catalog = onlySdkTokens(parseCatalog(rawTokens, rawConfigs));
    const chains = Object.values(catalog.tokens);
    if (!chains.some(tokens => tokens.length > 0)) logger.error("The swap token list has no usable tokens");
    // Every live chain has one; none at all means the chain config changed shape.
    else if (!chains.some(tokens => tokens.some(token => token.isNative))) logger.error("No native token is marked");
    else {
      const unmarked = Object.keys(catalog.tokens).filter(key => !catalog.tokens[key].some(token => token.isNative));
      if (unmarked.length > 0) logger.warn({ chains: unmarked }, "No native token is marked on these swap chains");
      // Without one, a chain can't be quoted and takes no 0xEeee placeholder.
      const unconfigured = Object.keys(catalog.tokens).filter(key => !catalog.chains[key]);
      if (unconfigured.length > 0) logger.warn({ chains: unconfigured }, "No valid chain config for these swap chains");
      // The quote pins asset managers from the SDK; none in the live config means it changed shape.
      if (!Object.values(catalog.chains).some(chain => chain.type === "EVM" && chain.swapContract)) {
        logger.error("No EVM chain config names an asset manager");
      }
      return catalog;
    }
  } catch (error) {
    // A rate limit tells the agent when to come back; anything else is the list being unavailable.
    if (error instanceof ActionError && error.code === "RATE_LIMITED") throw error;
    logger.error({ err: error }, "Failed to load the swap token catalog");
  }
  throw new ActionError("UPSTREAM_UNAVAILABLE", "The SODAX swap token list is unavailable.");
}
