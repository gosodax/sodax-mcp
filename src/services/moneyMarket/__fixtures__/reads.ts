/** A pool of three reserves and one wallet's position in it, as the chain reads give them. Not built. */

import { moneyMarketSupportedTokens } from "@sodax/types";
import type { MmReserve, MmUserRow, MmUserSummary, VaultShare } from "../types.js";

export const ARBITRUM = "0xa4b1.arbitrum";
export const BASE = "0x2105.base";
export const SOLANA = "solana";

type Packaged = {
  symbol: string;
  address: string;
  decimals: number;
  chainKey: string;
  hubAsset: string;
  vault: string;
};
const packaged = moneyMarketSupportedTokens as unknown as Record<string, Packaged[]>;

/** A packaged token, by chain and symbol. */
export function packagedToken(chainKey: string, symbol: string): Packaged {
  const token = packaged[chainKey]?.find(entry => entry.symbol === symbol);
  if (!token) throw new Error(`no ${symbol} on ${chainKey}`);
  return token;
}

export const ARB_USDC = packagedToken(ARBITRUM, "USDC");
export const BASE_USDC = packagedToken(BASE, "USDC");
export const ARB_ETH = packagedToken(ARBITRUM, "ETH");
export const USDC_VAULT = ARB_USDC.vault;
export const ETH_VAULT = ARB_ETH.vault;
/** A reserve the pool has and the packaged config has no token for. */
export const ORPHAN_VAULT = `0x${"d".repeat(40)}`;

export const units = (tokens: number, decimals = 18) => BigInt(tokens) * 10n ** BigInt(decimals);

export const reserve = (over: Partial<MmReserve> = {}): MmReserve => ({
  vault: USDC_VAULT,
  symbol: "sodaUSDC",
  decimals: 18,
  supplyApyPercent: 4.2,
  borrowApyPercent: 6.5,
  ltvBps: 7500,
  liquidationThresholdBps: 8000,
  availableLiquidity: units(200_000),
  supplyCap: units(1_000_000),
  borrowCap: units(500_000),
  totalSupplied: units(300_000),
  totalBorrowed: units(100_000),
  priceUsd: 1,
  frozen: false,
  paused: false,
  active: true,
  borrowingEnabled: true,
  collateral: true,
  eModes: [],
  ...over,
});

export const USDC_RESERVE = reserve();
export const ETH_RESERVE = reserve({
  vault: ETH_VAULT,
  symbol: "sodaETH",
  priceUsd: 2000,
  availableLiquidity: units(50),
  supplyCap: units(1000),
  borrowCap: null,
  totalSupplied: units(100),
  totalBorrowed: units(50),
});
export const ORPHAN_RESERVE = reserve({ vault: ORPHAN_VAULT, symbol: "sodahyTB", borrowingEnabled: false });

export const RESERVES = [USDC_RESERVE, ETH_RESERVE, ORPHAN_RESERVE];

/** Every chain's share of a vault, each holding `held` of its token with `room` left. */
export function sharesOf(vault: string, over: Record<string, Partial<VaultShare>> = {}): VaultShare[] {
  return Object.values(packaged)
    .flat()
    .filter(token => token.vault.toLowerCase() === vault.toLowerCase())
    .map(token => ({
      chainKey: token.chainKey,
      token: token.address,
      hubAsset: token.hubAsset,
      decimals: token.decimals,
      supported: true,
      room: units(1000, token.decimals),
      held: units(5000, token.decimals),
      ...over[token.chainKey],
    }));
}

export const row = (over: Partial<MmUserRow> = {}): MmUserRow => ({
  vault: USDC_VAULT,
  symbol: "sodaUSDC",
  decimals: 18,
  supplied: units(1000),
  suppliedUsd: 1000,
  borrowed: 0n,
  borrowedUsd: 0,
  usedAsCollateral: true,
  ...over,
});

export const HUB_WALLET = `0x${"c".repeat(40)}`;

/** 1,000 USDC supplied as collateral at an 80% threshold and 400 USDC borrowed: a health factor of 2. */
export const summary = (over: Partial<MmUserSummary> = {}): MmUserSummary => ({
  hubWallet: HUB_WALLET,
  healthFactor: 2,
  collateralUsd: 1000,
  debtUsd: 400,
  availableToBorrowUsd: 350,
  liquidationThreshold: 0.8,
  loanToValue: 0.75,
  eModeCategoryId: 0,
  rows: [row({ borrowed: units(400), borrowedUsd: 400 })],
  ...over,
});
