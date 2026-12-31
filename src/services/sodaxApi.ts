/**
 * SODAX API Service
 *
 * Client for fetching live data from the SODAX API.
 * Provides access to chains, tokens, transactions, volume, and more.
 */

import {
  CACHE_DURATION_MS,
  CHAIN_ALIASES,
  NETWORK_COUNT_EXCLUDED_CHAIN_KEYS,
  SODAX_API_BASE_URL,
  chainDisplayName,
} from "../constants.js";
import type {
  MoneyMarketAsset,
  OrderbookEntry,
  Partner,
  SwapToken,
  TokenSupply,
  Transaction,
  UserPosition,
  VolumeData,
  VolumeStats,
} from "../types.js";
import { TOOL_CONTRACT } from "./apiDriftContract.js";
import { HttpError, addRouteTemplates, fetchJson, fetchJsonOrNull } from "./http.js";
import { evmChainIdFor, intentChainId, sdkChainKeys } from "./sodax.js";
import { InputError } from "./toolFailure.js";
import { TtlCache } from "./ttlCache.js";

// Bounded: volume pages are cached per filter set, and callers choose the filters.
const cache = new TtlCache(CACHE_DURATION_MS, 1_000);

// The routes this client calls are the drift check's contract, so their log records keep their static segments (#110).
addRouteTemplates(
  SODAX_API_BASE_URL,
  Object.keys(TOOL_CONTRACT).map(key => key.split(" ")[1]),
);

type QueryParams = Record<string, string | number | boolean | undefined>;

/** `?a=1&b=2` from `params`, in order, leaving out undefined ones; a caller that also drops "" or 0 says so. */
function toQuery(params: QueryParams = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.append(key, String(value));
  }
  const text = query.toString();
  return text ? `?${text}` : "";
}

interface GetOptions {
  query?: QueryParams;
  /** Names the data in the failure: "Failed to fetch <label> from SODAX API". */
  label: string;
  /** Shares one read per URL for the cache's TTL. */
  cache?: boolean;
  /** A 404 or an empty body is null, not a failure. */
  orNull?: boolean;
}

function get<T>(path: string, { query, label, cache: cached = false, orNull = false }: GetOptions): Promise<T> {
  const url = `${SODAX_API_BASE_URL}${path}${toQuery(query)}`;
  const read = () =>
    (orNull ? fetchJsonOrNull<T>(url) : fetchJson<T>(url)).catch(cause => {
      throw new Error(`Failed to fetch ${label} from SODAX API`, { cause });
    }) as Promise<T>;
  return cached ? shared(url, read) : read();
}

/** What a server answers about the key a request carried, not about the request: another key may pass. */
const KEY_REFUSALS = [401, 403, 429];

/**
 * `read` once for `key` while it is fresh, shared by the callers that arrive while it runs. It goes out with the first
 * caller's key, so a caller that joined it reads again with its own when that key was refused.
 */
function shared<T>(key: string, read: () => Promise<T>, keep?: (value: T) => boolean): Promise<T> {
  const joined = cache.get(key) !== null;
  const reading = cache.shared(key, read, keep);
  if (!joined) return reading;
  return reading.catch(error => {
    const cause = error instanceof Error ? error.cause : undefined;
    if (cause instanceof HttpError && cause.keyed && KEY_REFUSALS.includes(cause.status)) return read();
    throw error;
  });
}

// Hashes, addresses and chain keys across all supported chains (0x-hex, base58,
// bech32, "name.near", "0.0.123", "injective-1") fit this set.
const PATH_PARAM_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** Validates user input bound for a URL path segment and returns it encoded. */
function pathParam(name: string, value: string): string {
  const trimmed = value.trim();
  if (!PATH_PARAM_PATTERN.test(trimmed) || trimmed === "." || trimmed === "..") {
    throw new InputError(`Invalid ${name}: use only letters, digits, ".", "_" or "-" (max 128 characters)`);
  }
  return encodeURIComponent(trimmed);
}

/**
 * Get all supported blockchain networks.
 *
 * The `/config/spoke/chains` endpoint returns an array of chain-key strings
 * (e.g. "0x2105.base", "sonic", "0x1.icon"), NOT chain objects — the return
 * type reflects that so callers can filter on the keys directly.
 */
export async function getSupportedChains(): Promise<string[]> {
  return shared(
    "chains",
    async () => {
      // API returns the array of chain keys directly.
      const data = await get<string[] | { data?: string[] }>("/config/spoke/chains", { label: "supported chains" });
      return Array.isArray(data) ? data : data?.data || [];
    },
    // An empty list is a bad answer, not a fact: caching it would refuse every chain for the TTL.
    chains => chains.length > 0,
  );
}

export interface ChainInfo {
  /** Canonical chain key — pass this as `chainId` to other tools. */
  key: string;
  /** Human-readable name, e.g. "Injective" for "injective-1". */
  name: string;
}

/**
 * Supported chains with human display names attached. `getSupportedChains`
 * returns raw keys (what the API and other tools use); this pairs each with a
 * readable name for presentation. Wound-down chains (ICON) are left out so the
 * list agrees with sodax_check_chain_support and the app-wide network count.
 */
export async function getSupportedChainsDetailed(): Promise<ChainInfo[]> {
  const chains = await getSupportedChains();
  return chains
    .filter(key => !NETWORK_COUNT_EXCLUDED_CHAIN_KEYS.includes(key))
    .map(key => ({ key, name: chainDisplayName(key) }));
}

/**
 * Count of publicly integrated networks, mirroring the frontend's
 * stats.ts fetchIntegratedNetworksCount(): the length of /config/spoke/chains
 * with wound-down chains (ICON) filtered out. Reuses getSupportedChains so it
 * shares the 2-minute cache.
 */
export async function getIntegratedNetworksCount(): Promise<number> {
  const chains = await getSupportedChains();
  return chains.filter(key => !NETWORK_COUNT_EXCLUDED_CHAIN_KEYS.includes(key)).length;
}

/**
 * Get available tokens for swapping on a specific chain
 */
export async function getSwapTokens(chainId?: string): Promise<SwapToken[]> {
  const chain = chainId ? pathParam("chainId", chainId) : undefined;
  const data = await get<unknown>(chain ? `/config/swap/${chain}/tokens` : "/config/swap/tokens", {
    label: "swap tokens",
    cache: true,
  });
  // API returns object keyed by chain ID, flatten if getting all
  let tokens: SwapToken[] = [];
  if (chainId && Array.isArray(data)) {
    tokens = data as SwapToken[];
  } else if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    // Flatten all chain tokens into single array
    const dataObj = data as Record<string, unknown>;
    for (const chain of Object.keys(dataObj)) {
      const chainTokens = dataObj[chain];
      if (Array.isArray(chainTokens)) {
        tokens.push(...chainTokens.map((t: SwapToken) => ({ ...t, chainId: chain })));
      }
    }
    if (tokens.length === 0) {
      tokens = (dataObj.data as SwapToken[]) || [];
    }
  }
  return tokens;
}

export interface ChainSupport {
  query: string;
  /** True when the query resolved to a chain in the LIVE registry. */
  supported: boolean;
  /** Canonical live chain key (e.g. "hedera", "0x2105.base") if resolved. */
  chainKey: string | null;
  /** Human display name of the resolved chain, if any. */
  displayName: string | null;
  /** How the query matched (the alias/key/suffix that resolved it), if any. */
  matchedAs: string | null;
  /**
   * Live key of a wound-down chain (e.g. "0x1.icon") the query named, if it
   * matched no supported chain — so the reply can say "being wound down"
   * rather than a bare "not found".
   */
  windingDownKey: string | null;
  /** The live supported-chain keys, for context and suggestions. */
  supportedChains: string[];
}

// Trailing words users append to a chain name that never change which chain
// they mean. Only stripped after a space, so a bare "chain" query is untouched.
const CHAIN_QUALIFIER_SUFFIX =
  /\s+(?:smart chain|c-chain|chain|network|mainnet|blockchain|protocol|pos|evm|hashgraph)$/;

/**
 * Resolve a human chain name / ticker / key to a key that IS in `liveChains`.
 *
 * The returned key is always drawn from `liveChains` (never a hardcoded alias
 * spelling), and all comparisons are case-insensitive, so a match can never be
 * defeated by the live registry re-casing or reformatting a key. A live match
 * (exact key, dotted suffix, or Cosmos `<slug>-<n>` slug) is tried before the
 * alias table, and an alias is resolved back to the live key it names.
 */
export function resolveChainKey(query: string, liveChains: string[]): { key: string | null; matchedAs: string | null } {
  const norm = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (!norm) return { key: null, matchedAs: null };

  // Does `needle` name a live key — as the key itself, its dotted suffix, or
  // its Cosmos slug (strip `-<n>`)? All lower-cased.
  const matchLive = (needle: string): string | undefined =>
    liveChains.find(k => {
      const kl = k.toLowerCase();
      return kl === needle || kl.split(".").pop() === needle || kl.replace(/-\d+$/, "") === needle;
    });

  // Try the query as typed, then with a trailing qualifier dropped
  // ("Robinhood Chain", "Avalanche C-Chain", "Polygon PoS", "BNB Smart Chain"),
  // so common phrasings don't produce a confident "unsupported".
  const stripped = norm.replace(CHAIN_QUALIFIER_SUFFIX, "");
  const candidates = stripped && stripped !== norm ? [norm, stripped] : [norm];

  for (const needle of candidates) {
    // 1. The query directly names a live chain.
    const direct = matchLive(needle);
    if (direct) return { key: direct, matchedAs: needle };

    // 2. The query is a known name/ticker/alias — map it to its canonical key,
    //    then resolve THAT back to the live registry's spelling.
    for (const [canonical, aliases] of Object.entries(CHAIN_ALIASES)) {
      if (!aliases.includes(needle)) continue;
      const cl = canonical.toLowerCase();
      const viaAlias = matchLive(cl) ?? matchLive(cl.split(".").pop() ?? cl) ?? matchLive(cl.replace(/-\d+$/, ""));
      if (viaAlias) return { key: viaAlias, matchedAs: needle };
    }
  }

  // 3. An EVM chain id, from the SDK's chain config (a new chain comes with the SDK bump), never a key prefix:
  //    "0x1.icon" is ICON, not chain id 1. SDK keys are lower case, as the live ones are compared above.
  const id = chainIdQuery(norm);
  const viaId = id === undefined ? undefined : liveChains.find(k => evmChainIdFor(k.toLowerCase()) === id);
  if (viaId) return { key: viaId, matchedAs: norm };

  return { key: null, matchedAs: null };
}

/** An EVM chain id typed as a query, in decimal or hex. */
function chainIdQuery(query: string): number | undefined {
  const q = query.trim();
  return /^(\d{1,15}|0x[0-9a-f]{1,12})$/i.test(q) ? Number(q) : undefined;
}

// Numbers that are one SDK chain's EVM chain id and another's intent relay chain id (1: Ethereum, Solana).
const CHAIN_ID_CLASHES = new Map<number, { evm: string; relay: string }>(
  sdkChainKeys.flatMap(evm => {
    const id = evmChainIdFor(evm);
    const relay =
      id === undefined ? undefined : sdkChainKeys.find(key => key !== evm && intentChainId(key) === `${id}`);
    return id !== undefined && relay ? [[id, { evm, relay }] as const] : [];
  }),
);

/**
 * Why a decimal number names no single chain for the builder tools, whose intent and relay data carry relay ids:
 * a "1" copied from them is Solana, not Ethereum. The swap tools take a number as the EVM chain id it is.
 */
export function chainIdClash(query: string): string | undefined {
  const q = query.trim();
  const clash = /^\d{1,15}$/.test(q) ? CHAIN_ID_CLASHES.get(Number(q)) : undefined;
  if (!clash) return undefined;
  const { evm, relay } = clash;
  return `${q} is ${chainDisplayName(evm)}'s EVM chain id and ${chainDisplayName(relay)}'s intent relay chain id. Pass the chain key: ${evm} or ${relay}.`;
}

/**
 * The live chain key a key, name, ticker or EVM chain id names ("Base" and "8453" are `0x2105.base`); refused with
 * the keys when none matches. Without the live list, the SDK's chains resolve it, else it goes on as given.
 */
export async function toChainKey(query: string): Promise<string> {
  const value = query.trim();
  const clash = chainIdClash(value);
  if (clash) throw new InputError(clash);
  if (sdkChainKeys.includes(value)) return value;
  const live = await getSupportedChains().catch((): string[] => []);
  if (live.includes(value)) return value;
  const { key } = resolveChainKey(value, live.length > 0 ? live : [...sdkChainKeys]);
  if (key) return key;
  if (live.length === 0) return value;
  const offered = live.filter(chain => !NETWORK_COUNT_EXCLUDED_CHAIN_KEYS.includes(chain));
  throw new InputError(`chainId names no SODAX chain. Pass one of these chain keys: ${offered.join(", ")}`);
}

/**
 * Answer "does SODAX support chain X?" in one hop. Resolves a name/ticker/key
 * against the LIVE `/config/spoke/chains` registry (minus wound-down chains, to
 * match the app-wide network count), so the answer is always current.
 */
export async function resolveChainSupport(query: string): Promise<ChainSupport> {
  const clash = chainIdClash(query);
  if (clash) throw new InputError(clash);
  const all = await getSupportedChains();
  // Exclude wound-down chains (ICON) so this agrees with /health, /api, the
  // landing page and README, which all report the filtered count.
  const supportedChains = all.filter(key => !NETWORK_COUNT_EXCLUDED_CHAIN_KEYS.includes(key));
  const { key, matchedAs } = resolveChainKey(query, supportedChains);
  const windingDownKey = key
    ? null
    : resolveChainKey(
        query,
        all.filter(k => NETWORK_COUNT_EXCLUDED_CHAIN_KEYS.includes(k)),
      ).key;
  return {
    query,
    supported: key !== null,
    chainKey: key,
    displayName: key ? chainDisplayName(key) : null,
    matchedAs,
    windingDownKey,
    supportedChains,
  };
}

/**
 * Look up a transaction/intent by hash
 */
export async function getTransaction(txHash: string): Promise<Transaction | null> {
  const hash = pathParam("txHash", txHash);
  const data = await get<{ data?: Transaction } | Transaction | null>(`/intent/tx/${hash}`, {
    label: "transaction",
    orNull: true,
  });
  if (data === null) return null;
  return ((data as { data?: Transaction })?.data || (data as Transaction)) ?? null;
}

/**
 * Get user's intent/transaction history
 */
export async function getUserTransactions(
  userAddress: string,
  options?: {
    limit?: number;
    offset?: number;
    fromBlock?: number;
    toBlock?: number;
  },
): Promise<Transaction[]> {
  const address = pathParam("userAddress", userAddress);
  const data = await get<{ items?: Transaction[]; data?: Transaction[] }>(`/intent/user/${address}`, {
    query: {
      limit: options?.limit,
      offset: options?.offset,
      fromBlock: options?.fromBlock,
      toBlock: options?.toBlock,
    },
    label: "user transactions",
  });
  // API returns { items, total, offset, limit }
  return data?.items || data?.data || [];
}

/**
 * Get solver volume data (filled intents) with filtering and pagination
 * Requires inputToken and outputToken. Don't mix block range with time range filters.
 */
export async function getVolume(options: {
  inputToken: string;
  outputToken: string;
  chainId?: number;
  solver?: string;
  fromBlock?: number;
  toBlock?: number;
  since?: string;
  until?: string;
  fromTs?: number;
  toTs?: number;
  sort?: "asc" | "desc";
  limit?: number;
  includeData?: boolean;
  cursor?: string;
}): Promise<VolumeData> {
  return get<VolumeData>("/solver/volume", {
    query: {
      inputToken: options.inputToken,
      outputToken: options.outputToken,
      includeData: options.includeData ?? false,
      chainId: options.chainId,
      solver: options.solver || undefined,
      fromBlock: options.fromBlock,
      toBlock: options.toBlock,
      since: options.since || undefined,
      until: options.until || undefined,
      fromTs: options.fromTs,
      toTs: options.toTs,
      sort: options.sort || undefined,
      limit: options.limit || undefined,
      cursor: options.cursor || undefined,
    },
    label: "volume data",
    cache: true,
  });
}

/**
 * Get aggregate solver volume stats (approximate filled-intent record count).
 * Backed by a collection-metadata read upstream and cached 60s server-side.
 */
export async function getVolumeStats(): Promise<VolumeStats> {
  return get<VolumeStats>("/solver/volume/stats", { label: "volume stats", cache: true });
}

/**
 * Get current orderbook entries from solver
 */
export async function getOrderbook(options: {
  limit?: number;
  offset?: number;
  srcChain?: number;
  dstChain?: number;
  inputToken?: string;
  outputToken?: string;
  creator?: string;
  deadlineBefore?: number;
  deadlineAfter?: number;
  excludeZeroDeadline?: boolean;
}): Promise<OrderbookEntry[]> {
  const data = await get<{ data?: OrderbookEntry[] } | OrderbookEntry[]>("/solver/orderbook", {
    // false is left out: some parsers read a present flag as true.
    query: { ...options, excludeZeroDeadline: options.excludeZeroDeadline || undefined },
    label: "orderbook",
  });
  // API returns { total, data }
  return (data as { data?: OrderbookEntry[] })?.data || (data as OrderbookEntry[]) || [];
}

/**
 * List lending/borrowing assets in money market
 */
export async function getMoneyMarketAssets(): Promise<MoneyMarketAsset[]> {
  const data = await get<MoneyMarketAsset[] | { data?: MoneyMarketAsset[] }>("/moneymarket/asset/all", {
    label: "money market assets",
    cache: true,
  });
  // API returns array directly
  return Array.isArray(data) ? data : data?.data || [];
}

/**
 * Get user's money market position
 */
export async function getUserPosition(userAddress: string): Promise<UserPosition | null> {
  const address = pathParam("userAddress", userAddress);
  const data = await get<{ data?: UserPosition } | UserPosition | null>(`/moneymarket/position/${address}`, {
    label: "user position",
    orNull: true,
  });
  if (data === null) return null;
  return ((data as { data?: UserPosition })?.data || (data as UserPosition)) ?? null;
}

/**
 * List SODAX integration partners
 */
export async function getPartners(chainId?: number): Promise<Partner[]> {
  const data = await get<Partner[] | { data?: Partner[]; partners?: Partner[] }>("/partners", {
    query: { chainId },
    label: "partners",
    cache: true,
  });
  return Array.isArray(data) ? data : data?.data || data?.partners || [];
}

/**
 * Get SODA token supply info
 */
export async function getTokenSupply(): Promise<TokenSupply> {
  const data = await get<{ data?: TokenSupply } | TokenSupply>("/sodax/supply", { label: "token supply", cache: true });
  // API returns data directly
  return (data as { data?: TokenSupply })?.data || (data as TokenSupply);
}

/**
 * Get full config (all chains + all tokens in one call)
 */
export async function getAllConfig(): Promise<unknown> {
  return get("/config/all", { label: "config", cache: true });
}

/**
 * Get chain ID to intent relay chain ID mapping
 */
export async function getRelayChainIdMap(): Promise<unknown> {
  return get("/config/relay/chain-id-map", { label: "relay chain ID map", cache: true });
}

/**
 * Get full spoke chain configs
 */
export async function getAllChainsConfigs(): Promise<unknown> {
  return get("/config/spoke/all-chains-configs", { label: "spoke chain configs", cache: true });
}

/**
 * Get hub (Sonic) assets representing spoke tokens
 */
export async function getHubAssets(chainId?: string): Promise<unknown> {
  const chain = chainId ? pathParam("chainId", chainId) : undefined;
  return get(chain ? `/config/hub/${chain}/assets` : "/config/hub/assets", { label: "hub assets", cache: true });
}

/**
 * Get money market supported tokens
 */
export async function getMoneyMarketTokens(chainId?: string): Promise<unknown> {
  const chain = chainId ? pathParam("chainId", chainId) : undefined;
  return get(chain ? `/config/money-market/${chain}/tokens` : "/config/money-market/tokens", {
    label: "money market tokens",
    cache: true,
  });
}

/**
 * Get money market reserve assets
 */
export async function getMoneyMarketReserveAssets(): Promise<unknown> {
  return get("/config/money-market/reserve-assets", { label: "money market reserve assets", cache: true });
}

/**
 * Get AMM NFT liquidity positions
 */
export async function getAmmNftPositions(options?: {
  owner?: string;
  offset?: number;
  limit?: number;
}): Promise<unknown> {
  return get("/amm/nft-positions", {
    query: {
      owner: options?.owner || undefined,
      offset: options?.offset || undefined,
      limit: options?.limit || undefined,
    },
    label: "AMM NFT positions",
  });
}

/**
 * Get OHLCV candle data for an AMM pool
 */
export async function getAmmPoolCandles(
  chainId: string,
  poolId: string,
  options?: { interval?: string; from?: number; to?: number },
): Promise<unknown> {
  const chain = pathParam("chainId", chainId);
  const pool = pathParam("poolId", poolId);
  return get(`/amm/pools/${chain}/${pool}/candles`, {
    query: { interval: options?.interval || undefined, from: options?.from, to: options?.to },
    label: "AMM pool candles",
  });
}

/**
 * Look up an intent by its intent hash (not tx hash). A hash can recur: `open` asks for the instance open now.
 */
export async function getIntent(intentHash: string, open?: boolean): Promise<unknown> {
  const hash = pathParam("intentHash", intentHash);
  const data = await get<{ data?: unknown } | null>(`/intent/${hash}`, {
    query: { open: open || undefined },
    label: "intent",
    orNull: true,
  });
  if (data === null) return null;
  return data?.data ?? data ?? null;
}

/**
 * Get solver intent details by intent hash
 */
export async function getSolverIntent(intentHash: string, includeAll?: boolean): Promise<unknown> {
  const hash = pathParam("intentHash", intentHash);
  return get(`/solver/intents/${hash}`, {
    query: { includeAll: includeAll || undefined },
    label: "solver intent",
    orNull: true,
  });
}

/**
 * Get a single money market asset by reserve address
 */
export async function getMoneyMarketAsset(reserveAddress: string): Promise<unknown> {
  const reserve = pathParam("reserveAddress", reserveAddress);
  return get(`/moneymarket/asset/${reserve}`, { label: "money market asset", orNull: true });
}

/**
 * Get borrowers for a specific money market asset
 */
export async function getMoneyMarketAssetBorrowers(
  reserveAddress: string,
  options?: { offset?: number; limit?: number },
): Promise<unknown> {
  const reserve = pathParam("reserveAddress", reserveAddress);
  return get(`/moneymarket/asset/${reserve}/borrowers`, {
    query: { offset: options?.offset || undefined, limit: options?.limit || undefined },
    label: "money market asset borrowers",
  });
}

/**
 * Get suppliers for a specific money market asset
 */
export async function getMoneyMarketAssetSuppliers(
  reserveAddress: string,
  options?: { offset?: number; limit?: number },
): Promise<unknown> {
  const reserve = pathParam("reserveAddress", reserveAddress);
  return get(`/moneymarket/asset/${reserve}/suppliers`, {
    query: { offset: options?.offset || undefined, limit: options?.limit || undefined },
    label: "money market asset suppliers",
  });
}

/**
 * Get all money market borrowers
 */
export async function getMoneyMarketBorrowers(options?: {
  offset?: number;
  limit?: number;
}): Promise<unknown> {
  return get("/moneymarket/borrowers", {
    query: { offset: options?.offset || undefined, limit: options?.limit || undefined },
    label: "money market borrowers",
  });
}

/**
 * Get partner summary by receiver address
 */
export async function getPartnerSummary(receiver: string, chainId?: string): Promise<unknown> {
  const partner = pathParam("receiver", receiver);
  return get(`/partners/${partner}/summary`, {
    query: { chainId: chainId || undefined },
    label: "partner summary",
    orNull: true,
  });
}

/**
 * Get SODA total supply (plain number)
 */
export async function getTotalSupply(): Promise<unknown> {
  return get("/sodax/total_supply", { label: "total supply" });
}

/**
 * Get SODA circulating supply (plain number)
 */
export async function getCirculatingSupply(): Promise<unknown> {
  return get("/sodax/circulating_supply", { label: "circulating supply" });
}

/**
 * Clear all cached data
 */
export function clearCache(): void {
  cache.clear();
}

/**
 * Get cache statistics
 */
export function getCacheStats(): { size: number; keys: string[] } {
  return cache.stats();
}
