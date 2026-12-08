/**
 * The pool's reserves as the tools list them: each joined to the chain tokens that map to it, with what every chain
 * can still take and pay out. The reserves are the pool's last read (`mmReserves` keeps it half a minute); a vault's
 * shares and a listing's rate limits are cached here as long.
 */

import { type XToken, moneyMarketConfig, moneyMarketSupportedTokens } from "@sodax/types";
import { sameHex } from "../../constants.js";
import { ActionError } from "../shared/errors.js";
import { resolveChain, toChain } from "../shared/resolver.js";
import { type CatalogToken, findToken } from "../shared/tokens.js";
import { rescale } from "../shared/units.js";
import { clearReservesSnapshot, isVaultHubAsset, mmReserves, spokeRateLimit, vaultShares } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { TtlCache } from "../ttlCache.js";
import { getMoneyMarketCatalog } from "./catalog.js";
import { MM_LATEST_SEND_MS } from "./records.js";
import { payoutChains, rateLimitReadable, supplyChains } from "./sources.js";
import type { MmAction, MmReserve, RateLimit, VaultShare } from "./types.js";

/** Which reserves a listing keeps. `action`: only those open for it now. */
export interface MarketFilter {
  chain?: string;
  token?: string;
  action?: "supply" | "borrow";
}

/** What a supply or a repay from a chain can still be, for one token. */
export interface SupplyRoom {
  /** False: the vault takes no deposit of this chain's token. */
  supported: boolean;
  /** In the chain token's base units: 0 at or over the chain's cap. `null`: no cap. */
  room: bigint | null;
}

/** What a withdraw or a borrow can pay out to a chain now, for one token. */
export type PayoutRoom = {
  /** The chain's rate limit on the token; `null` where it has none to read (not an EVM spoke). */
  rateLimit: RateLimit | null;
  /** The chain has a rate limit this server can't read (not an EVM spoke): `available` is what the vault holds alone. */
  rateLimitUnchecked?: true;
} & (
  | {
      /** What the vault holds of this chain's token, in the chain token's base units. */
      held: bigint;
      /** The smaller of `held` and the rate limit's `available`, in the chain token's base units. */
      available: bigint;
    }
  /** The vault token itself, paid out as it is: the pool's liquidity alone bounds it. */
  | { held: null; available: null }
);

/** A reserve's token on one chain, with what can be supplied from there and paid out there now. */
export interface MarketChain {
  chain: ChainInfo;
  /** The token on that chain: its address, symbol and decimals there. */
  token: { address: string; symbol: string; decimals: number };
  /**
   * Unset in a listing no chain or token narrowed: a chain's figures are a read per vault, and per token on it. `null`:
   * no supply starts from this chain here.
   */
  supply?: SupplyRoom | null;
  /** Unset likewise. `null`: nothing is paid out to this chain here, or its rate limit couldn't be read now. */
  payout?: PayoutRoom | null;
  /** The chain pays out, and its rate limit couldn't be read now: unknown, not zero. */
  payoutUnread?: true;
}

export interface Market {
  reserve: MmReserve;
  /** No token in the packaged config maps to it: its figures are shown, and no tool here acts on it. */
  readOnly: boolean;
  /** Empty for a read-only reserve. */
  chains: MarketChain[];
}

const cache = new TtlCache(30_000);

/** Test only. */
export function clearMarketsCache(): void {
  cache.clear();
  clearReservesSnapshot();
}

const sharesOf = (vault: string) => cache.shared(`shares:${vault.toLowerCase()}`, () => vaultShares(vault));
/** A chain's rate limit on a token as a listing shows it: up to 30 seconds old. A prepare reads its own afresh. */
const listedLimit = (token: CatalogToken) =>
  cache.shared(`limit:${token.chainKey}:${token.address}`, () => spokeRateLimit(token.chainKey, token.address));

interface Listed {
  token: CatalogToken;
  /** The reserve it maps to, by its vault token's address. */
  vault: string;
}

let listed: Listed[] | undefined;

/** Every catalog token with its reserve. The catalog's own entries drop the `vault`, so it is read beside them. */
function listedTokens(): Listed[] {
  if (listed) return listed;
  const catalog = getMoneyMarketCatalog();
  const packaged: Record<string, readonly XToken[]> = moneyMarketSupportedTokens;
  listed = Object.entries(packaged).flatMap(([chainKey, entries]) =>
    entries.flatMap(({ address, vault }) => {
      const token = findToken(catalog, chainKey, address);
      return token ? [{ token, vault }] : [];
    }),
  );
  return listed;
}

/**
 * bnUSD's reserve, by its vault: borrowed from and repaid to its debt reserve, which the SDK merges into it. Its
 * liquidity is what can still be minted (`MmReserve.withdrawable` is what a withdraw draws on).
 */
export const isBnUsd = (vault: string): boolean => sameHex(vault, moneyMarketConfig.bnUSDVault);

/** A reserve's tokens, on one chain or on all. */
export function tokensOf(vault: string, chainKey?: string): CatalogToken[] {
  return listedTokens()
    .filter(entry => sameHex(entry.vault, vault) && (!chainKey || entry.token.chainKey === chainKey))
    .map(entry => entry.token);
}

/** The vault a chain's token maps to, where the money market lists it. */
export function vaultOf(chainKey: string, address: string): string | undefined {
  const token = findToken(getMoneyMarketCatalog(), chainKey, address);
  return token && listedTokens().find(entry => entry.token === token)?.vault;
}

function listedToken(chainKey: string, address: string): Listed {
  const token = findToken(getMoneyMarketCatalog(), chainKey, address);
  const found = token && listedTokens().find(entry => entry.token === token);
  if (!found) {
    throw new ActionError("UNKNOWN_TOKEN", "The money market doesn't list that token on that chain.", {
      details: { field: "token", chainKey },
    });
  }
  return found;
}

const shareOf = (shares: VaultShare[], token: CatalogToken) =>
  shares.find(
    share =>
      share.chainKey === token.chainKey && findToken(getMoneyMarketCatalog(), share.chainKey, share.token) === token,
  );

/**
 * A token the vault's read doesn't name is one it takes nothing of. A vault token itself, which the hub lists as a
 * token too, is supplied as it is: no vault caps it (`isVaultHubAsset`).
 */
function supplyOf(shares: VaultShare[], token: CatalogToken): SupplyRoom {
  if (isVaultHubAsset(token.hubAsset)) return { supported: true, room: null };
  const share = shareOf(shares, token);
  if (!share) return { supported: false, room: 0n };
  return {
    supported: share.supported,
    room: share.room === null ? null : rescale(share.room, share.decimals, token.decimals),
  };
}

/** A chain's room under the reserve's own room for a supply too, in the chain token's base units. */
function within(room: SupplyRoom, reserve: MmReserve, token: CatalogToken): SupplyRoom {
  const left = reserveRoom(reserve, "supply");
  if (!room.supported || left === null) return room;
  const capped = rescale(left, reserve.decimals, token.decimals);
  return { supported: true, room: room.room !== null && room.room < capped ? room.room : capped };
}

function payoutOf(shares: VaultShare[], token: CatalogToken, rateLimit: RateLimit | null): PayoutRoom {
  if (isVaultHubAsset(token.hubAsset)) return { held: null, rateLimit, available: null };
  const share = shareOf(shares, token);
  const held = share ? rescale(share.held, share.decimals, token.decimals) : 0n;
  // A bucket of size 0 is a token with no limit set, not one that lets nothing out.
  const limited = rateLimit !== null && rateLimit.max > 0n;
  return {
    held,
    rateLimit,
    // No figure isn't a limit that passed.
    ...(!rateLimitReadable(token.chainKey) && { rateLimitUnchecked: true as const }),
    available: limited && rateLimit.available < held ? rateLimit.available : held,
  };
}

/** What a withdraw or a borrow of the reserve draws on, in its vault token base units. */
export const liquidityFor = (reserve: MmReserve, action: MmAction) =>
  action === "withdraw" ? (reserve.withdrawable ?? reserve.availableLiquidity) : reserve.availableLiquidity;

const YEAR_MS = 365 * 24 * 3600 * 1000;

/**
 * What the reserve's supply or borrow cap leaves, in its vault token base units; `null` with no cap. `aheadMs` grows
 * the total by that long of interest at its APY, at least what it accrues (the pool checks the cap against the total
 * with interest to the block), so an amount offered now still fits when it is prepared again or runs.
 */
export function capLeft(reserve: MmReserve, action: "supply" | "borrow", aheadMs = 0): bigint | null {
  const supply = action === "supply";
  const cap = supply ? reserve.supplyCap : reserve.borrowCap;
  if (cap === null) return null;
  const used = supply ? reserve.totalSupplied : reserve.totalBorrowed;
  const apy = supply ? reserve.supplyApyPercent : reserve.borrowApyPercent;
  // In parts per 10^8, rounded up; an APY the pool doesn't give as a number grows nothing.
  const parts = Number.isFinite(apy) && apy > 0 ? Math.ceil((apy * 1e6 * aheadMs) / YEAR_MS) : 0;
  const grown = used + (used * BigInt(parts)) / 100_000_000n;
  return cap > grown ? cap - grown : 0n;
}

/**
 * What in the reserve's state shuts `action`, if anything. A frozen reserve still takes a withdraw or a repay. bnUSD is
 * borrowed from and repaid to its debt reserve, so those two go by that reserve's state.
 */
export function shutBy(
  reserve: MmReserve,
  action: MmAction,
): "inactive" | "paused" | "frozen" | "borrowing_off" | undefined {
  const state = ((action === "borrow" || action === "repay") && reserve.debtState) || reserve;
  if (!state.active) return "inactive";
  if (state.paused) return "paused";
  if ((action === "supply" || action === "borrow") && state.frozen) return "frozen";
  if (action === "borrow" && !state.borrowingEnabled) return "borrowing_off";
  return undefined;
}

/**
 * How much `action` can still move through the reserve by its state, cap and liquidity, in its vault token base
 * units: 0 where its state shuts the action, `null` where nothing bounds it. A frozen reserve still takes a withdraw
 * or a repay. A figure offered to an agent: the caps leave the interest until a build sent at the latest runs.
 */
export function reserveRoom(reserve: MmReserve, action: MmAction): bigint | null {
  if (shutBy(reserve, action)) return 0n;
  if (action === "supply") return capLeft(reserve, action, MM_LATEST_SEND_MS);
  if (action === "withdraw") return liquidityFor(reserve, action);
  if (action === "repay") return null;
  const cap = capLeft(reserve, action, MM_LATEST_SEND_MS);
  return cap !== null && cap < reserve.availableLiquidity ? cap : reserve.availableLiquidity;
}

/** Open for a new supply or borrow now. */
function openFor(reserve: MmReserve, action: "supply" | "borrow"): boolean {
  const room = reserveRoom(reserve, action);
  return room === null || room > 0n;
}

const names = (token: CatalogToken, query: string) =>
  sameHex(token.symbol, query) || sameHex(token.address, query) || (token.isNative && sameHex(query, "native"));

/**
 * The tokens of a reserve a listing shows, or none to leave the reserve out. `chain` keeps that chain's; `token`
 * names a chain token (its rows alone on a chain asked for, else the reserve's on every chain) or the reserve itself.
 */
function shown(reserve: MmReserve, { token }: MarketFilter, chain?: ChainInfo): CatalogToken[] | undefined {
  const tokens = tokensOf(reserve.vault, chain?.key);
  if (chain && tokens.length === 0) return undefined;
  if (token === undefined) return tokens;
  const named = tokens.filter(entry => names(entry, token));
  if (chain && named.length > 0) return named;
  return named.length > 0 || sameHex(reserve.symbol, token) || sameHex(reserve.vault, token) ? tokens : undefined;
}

/**
 * A chain row with its figures: what a supply from the chain can still be (the smaller of its room in the vault and
 * the reserve's cap), and what can be paid out to it, under its rate limit where it pays out.
 */
async function withRooms(
  token: CatalogToken,
  reserve: MmReserve,
  { supplies, payouts }: { supplies: Set<string>; payouts: Set<string> },
): Promise<MarketChain> {
  const pays = payouts.has(token.chainKey);
  // Started with the shares' read; `undefined` once it failed: one chain's RPC down doesn't fail the listing.
  const limit = pays ? listedLimit(token).catch(() => undefined) : undefined;
  const shares = await sharesOf(reserve.vault);
  const row = {
    ...rowOf(token),
    supply: supplies.has(token.chainKey) ? within(supplyOf(shares, token), reserve, token) : null,
  };
  if (!limit) return { ...row, payout: null };
  const rateLimit = await limit;
  // An unread rate limit isn't shown as nothing to pay out.
  return rateLimit === undefined
    ? { ...row, payout: null, payoutUnread: true }
    : { ...row, payout: payoutOf(shares, token, rateLimit) };
}

const rowOf = (token: CatalogToken): MarketChain => ({
  chain: toChain(token.chainKey),
  token: { address: token.address, symbol: token.symbol, decimals: token.decimals },
});

/**
 * The reserves `filter` keeps, each with its chains. A chain's figures (`supply`, `payout`) are read only when a
 * chain or a token narrows the listing. A failed read of the reserves or a vault fails as a bare error.
 */
export async function listMarkets(filter: MarketFilter = {}): Promise<Market[]> {
  const chain = filter.chain ? resolveChain(getMoneyMarketCatalog(), filter.chain) : undefined;
  const narrowed = chain !== undefined || filter.token !== undefined;
  const kept = (await mmReserves()).flatMap(reserve => {
    const tokens = shown(reserve, filter, chain);
    const readOnly = tokensOf(reserve.vault).length === 0;
    if (!tokens || (filter.action && (readOnly || !openFor(reserve, filter.action)))) return [];
    return [{ reserve, readOnly, tokens }];
  });
  if (!narrowed) return kept.map(({ tokens, ...market }) => ({ ...market, chains: tokens.map(rowOf) }));
  const chains = { supplies: new Set(supplyChains()), payouts: new Set(payoutChains()) };
  return Promise.all(
    kept.map(async ({ tokens, ...market }) => ({
      ...market,
      chains: await Promise.all(tokens.map(token => withRooms(token, market.reserve, chains))),
    })),
  );
}

/**
 * The reserve a chain's token maps to, by the `vault` of its packaged config entry. Refuses a token the money market
 * doesn't list on that chain (`UNKNOWN_TOKEN`).
 */
export async function reserveFor(chainKey: string, tokenAddress: string): Promise<MmReserve> {
  const { vault } = listedToken(chainKey, tokenAddress);
  const reserve = (await mmReserves()).find(candidate => sameHex(candidate.vault, vault));
  if (!reserve) {
    throw new ActionError("UNKNOWN_TOKEN", "The lending pool has no reserve for that token.", {
      details: { field: "token", chainKey },
    });
  }
  return reserve;
}

/** What the vault still accepts of a chain's token. */
export async function supplyRoom(chainKey: string, tokenAddress: string): Promise<SupplyRoom> {
  const { token, vault } = listedToken(chainKey, tokenAddress);
  return supplyOf(await sharesOf(vault), token);
}

/**
 * What can be paid out to a chain in its token now: the vault's share of the chain, under the chain's rate limit.
 * The rate limit is read each time: a prepare decides on it, and every user's payout moves it.
 */
export async function payoutRoom(chainKey: string, tokenAddress: string): Promise<PayoutRoom> {
  const { token, vault } = listedToken(chainKey, tokenAddress);
  const [shares, rateLimit] = await Promise.all([sharesOf(vault), spokeRateLimit(chainKey, token.address)]);
  return payoutOf(shares, token, rateLimit);
}
