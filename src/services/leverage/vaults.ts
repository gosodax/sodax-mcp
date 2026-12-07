/**
 * The leverage-yield vaults, pinned from the packaged SDK config as the chains' contracts are: a vault this server
 * deposits into or withdraws from is one it knows the address of, whatever an upstream list says. What changes (the
 * rates, what the vault holds) is read from the leverage-yield API and kept a minute.
 */

import { LsodaTokens, SodaTokens, leverageYieldVaults } from "@sodax/types";
import { sameHex as same } from "../../constants.js";
import { logger } from "../logger.js";
import { ActionError } from "../shared/errors.js";
import { ask, pickOr } from "../shared/recovery.js";
import { formatUnits } from "../shared/units.js";
import { usdValue } from "../shared/usd.js";
import { TtlCache } from "../ttlCache.js";
import { type EffectiveApr, getEffectiveApr, getTotalAssets } from "./leverageApi.js";

export interface Vault {
  /** The share token's symbol, the vault's name: `lsodaWEETH`. */
  name: string;
  /** The vault on the hub, which is also its share token. */
  address: string;
  shareDecimals: number;
  /** What the vault holds, a hub token. */
  asset: { address: string; symbol: string; decimals: number };
}

const assetOf = (address: string): Vault["asset"] | undefined => {
  const token = Object.values(SodaTokens).find(soda => same(soda.address, address));
  return token && { address: token.address, symbol: token.symbol, decimals: token.decimals };
};

const shareDecimalsOf = (address: string) =>
  Object.values(LsodaTokens).find(share => same(share.address, address))?.decimals;

// A packaged vault whose asset or share token isn't packaged is left out and logged: one bad vault turns off that
// vault, never the server, and its decimals are never guessed.
export const VAULTS: readonly Vault[] = leverageYieldVaults.flatMap(vault => {
  const asset = assetOf(vault.asset);
  const shareDecimals = shareDecimalsOf(vault.vault);
  if (asset && shareDecimals !== undefined) return [{ name: vault.name, address: vault.vault, shareDecimals, asset }];
  logger.error(
    { "vault.name": vault.name, "vault.address": vault.vault, missing: asset ? "share token" : "asset" },
    "A packaged leverage vault is skipped: its token isn't packaged",
  );
  return [];
});

/** A vault by its name (`lsodaWEETH`), its address, or its asset's symbol (`weETH`); UNKNOWN_VAULT otherwise. */
export function resolveVault(query: string): Vault {
  const wanted = query.trim().toLowerCase();
  const vault = VAULTS.find(
    ({ name, address, asset }) =>
      name.toLowerCase() === wanted || same(address, wanted) || asset.symbol.toLowerCase() === wanted,
  );
  if (vault) return vault;
  throw new ActionError("UNKNOWN_VAULT", "No SODAX leverage vault matches that name or address.", {
    details: { field: "vault", vaults: VAULTS.map(({ name }) => name) },
    recovery: pickOr(
      "vault",
      VAULTS.map(({ name, asset }) => ({ label: `${name} (${asset.symbol})`, args: { vault: name } })),
    ),
  });
}

// RAY (1e27) is 100%: a rate as a percent, two decimals, its sign kept.
const RAY_PER_BASIS_POINT = 10n ** 23n;
const percentOfRay = (ray: string) => Number(BigInt(ray) / RAY_PER_BASIS_POINT) / 100;

/** A vault as `sodax_leverage_vaults` shows it: the rates in percent, the multiple, what it holds. */
export interface VaultFacts {
  name: string;
  address: string;
  asset: { symbol: string; address: string };
  /** The yield a depositor earns now, net of the borrowing cost, in percent a year: it can be negative. */
  netAprPercent: number;
  /** Its parts, in percent a year. */
  aprParts: {
    supplyPercent: number;
    borrowPercent: number;
    stakingPercent: number;
    stakingSource: string;
    /** The staking yield is a fallback figure, not a live read. */
    stakingStale: boolean;
  };
  /** How much of the asset the vault holds for each 1 deposited, at its target: 1 ÷ (1 − target LTV), the rest borrowed. */
  exposure: number;
  targetLtvPercent: number;
  /** Everything the vault holds: the most a single deposit or withdraw can move is far less. */
  totalAssets: { amount: string; usd: string | null };
}

const factsCache = new TtlCache(60_000);

/** Test only. */
export function clearVaultFacts(): void {
  factsCache.clear();
}

function toFacts(vault: Vault, apr: EffectiveApr, totalAssets: bigint, usd: number | null): VaultFacts {
  return {
    name: vault.name,
    address: vault.address,
    asset: { symbol: vault.asset.symbol, address: vault.asset.address },
    netAprPercent: percentOfRay(apr.effectiveNetAprRay),
    aprParts: {
      supplyPercent: percentOfRay(apr.supplyAprRay),
      borrowPercent: percentOfRay(apr.borrowAprRay),
      stakingPercent: percentOfRay(apr.lsdApr.aprRay),
      stakingSource: apr.lsdApr.label,
      stakingStale: apr.lsdApr.stale,
    },
    // The SDK's multiplier is debt ÷ equity: the exposure is one more.
    exposure: 1 + Number((BigInt(apr.leverageMultiplierWad) * 100n) / 10n ** 18n) / 100,
    targetLtvPercent: Number(apr.targetLtvBps) / 100,
    totalAssets: { amount: formatUnits(totalAssets, vault.asset.decimals), usd: usd?.toFixed(2) ?? null },
  };
}

/** A vault's rates and holdings now, read once a minute at most. */
export async function vaultFacts(vault: Vault): Promise<VaultFacts> {
  const cached = factsCache.get<VaultFacts>(vault.address);
  if (cached) return cached;
  const [apr, totalAssets] = await Promise.all([getEffectiveApr(vault.address), getTotalAssets(vault.address)]);
  const usd = await usdValue(vault.asset.address, formatUnits(totalAssets, vault.asset.decimals));
  const facts = toFacts(vault, apr, totalAssets, usd);
  factsCache.set(vault.address, facts);
  return facts;
}

/**
 * A quote refused for want of a route: in a vault this small that is the amount, not the token. Not retryable, and
 * the vault's size says how much smaller to go. Any other failure is the quote's own.
 */
export async function tooLargeFor(vault: Vault, error: unknown): Promise<unknown> {
  if (!(error instanceof ActionError) || error.details?.reason !== "no_route") return error;
  const usd = await vaultFacts(vault)
    .then(facts => facts.totalAssets.usd)
    .catch(() => null);
  const size = usd
    ? ` It holds about $${Number(usd).toLocaleString("en-US", { maximumFractionDigits: 0 })} in all.`
    : "";
  return new ActionError("AMOUNT_TOO_LARGE", `No route was found for this amount into or out of ${vault.name}.`, {
    explain: `The vault is small, so a large amount finds no route.${size} A smaller amount may, or another token where one is received.`,
    details: { field: "amount", vault: vault.name, ...(usd && { totalAssetsUsd: usd }) },
    retryable: false,
    // A withdraw's received token may be the cause too: the quote's own ask keeps it.
    recovery: error.recovery ?? ask("amount"),
  });
}
