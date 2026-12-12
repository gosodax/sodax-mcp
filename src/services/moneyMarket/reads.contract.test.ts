/**
 * The money market reads against the live hub and an EVM spoke: `pnpm test:contract`. Reads only. The shapes these
 * reads take are written here by hand (the SDK's reserve and user fields, the vault room, the rate limit ABI), so a
 * change on the other side shows here before it skews an amount offered or a health factor.
 */

import { moneyMarketConfig, spokeChainConfig } from "@sodax/types";
import { http, createPublicClient, parseAbi, parseAbiItem } from "viem";
import { describe, expect, it } from "vitest";
import { initSodax, mmReserves, mmUserSummary, spokeRateLimit, vaultShares } from "../sodax.js";
import { getMoneyMarketCatalog } from "./catalog.js";
import { isBnUsd, vaultOf } from "./reserves.js";

await initSodax();

const ARBITRUM = "0xa4b1.arbitrum";
const SONIC_BLOCKS = 50_000n; // about a day
const BORROW = parseAbiItem(
  "event Borrow(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint8 interestRateMode, uint256 borrowRate, uint16 indexed referralCode)",
);

// The pool's and its tokens' reads behind its supply cap check, as Aave v3 has them.
const POOL_ABI = parseAbi([
  "function getReserveNormalizedIncome(address) view returns (uint256)",
  "function getReserveNormalizedVariableDebt(address) view returns (uint256)",
  "function getReserveData(address) view returns ((uint256 configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury, uint128 unbacked, uint128 isolationModeTotalDebt))",
  "function scaledTotalSupply() view returns (uint256)",
]);

const reserves = await mmReserves();

describe("money market reserves on the hub", () => {
  it("reads every reserve in the units the guards take", () => {
    expect(reserves.length).toBeGreaterThan(0);
    for (const reserve of reserves) {
      expect(Number.isInteger(reserve.decimals) && reserve.decimals > 0 && reserve.decimals <= 36).toBe(true);
      expect(Number.isFinite(reserve.supplyApyPercent) && reserve.supplyApyPercent >= 0).toBe(true);
      expect(Number.isFinite(reserve.borrowApyPercent) && reserve.borrowApyPercent >= 0).toBe(true);
      expect(reserve.ltvBps).toBeLessThanOrEqual(reserve.liquidationThresholdBps);
      expect(reserve.liquidationThresholdBps).toBeLessThanOrEqual(10_000);
      expect(reserve.availableLiquidity).toBeGreaterThanOrEqual(0n);
      expect(reserve.totalBorrowed).toBeGreaterThanOrEqual(0n);
      for (const cap of [reserve.supplyCap, reserve.borrowCap]) {
        expect(cap === null || cap > 0n).toBe(true);
      }
      // bnUSD's figures are its merged reserve's (gosodax/sodax-sdks#739): its liquidity is the mint room.
      if (!isBnUsd(reserve.vault)) expect(reserve.totalBorrowed).toBeLessThanOrEqual(reserve.totalSupplied);
      expect(reserve.priceUsd === null || (Number.isFinite(reserve.priceUsd) && reserve.priceUsd > 0)).toBe(true);
    }
  });

  // The pool weighs a supply cap against its aTokens and what the treasury accrued, the treasury's share of the debt's
  // interest since the reserve was last touched included (`updateState` runs first), with interest to the block, in
  // Aave v3's rounding. The guards weigh it against `totalSupplied`: it must count no less, or a supply the guards pass
  // reverts on the hub. Read a few seconds after the reserves, so held to a minute of interest at the reserve's APY (a
  // supply landing in those seconds would fail it once).
  it("counts toward a supply cap no less than the pool does", async () => {
    // JSON-RPC batches: a call per reserve one by one runs past the test's time, and the RPC refuses a batch too large.
    const sonic = createPublicClient({
      transport: http(spokeChainConfig.sonic.rpcUrl, { batch: { batchSize: 50 } }),
    });
    const pool = moneyMarketConfig.lendingPool as `0x${string}`;
    const capped = reserves.filter(reserve => reserve.supplyCap !== null && !isBnUsd(reserve.vault));
    expect(capped.length).toBeGreaterThan(0);
    const RAY = 10n ** 27n;
    const rayMul = (a: bigint, b: bigint) => (a * b + RAY / 2n) / RAY;
    const rayDiv = (a: bigint, b: bigint) => (a * RAY + b / 2n) / b;
    const percentMul = (a: bigint, bps: bigint) => (a * bps + 5_000n) / 10_000n;
    const read = async (reserve: (typeof capped)[number]) => {
      const vault = reserve.vault as `0x${string}`;
      const [data, income, debtIndex] = await Promise.all([
        sonic.readContract({ address: pool, abi: POOL_ABI, functionName: "getReserveData", args: [vault] }),
        sonic.readContract({ address: pool, abi: POOL_ABI, functionName: "getReserveNormalizedIncome", args: [vault] }),
        sonic.readContract({
          address: pool,
          abi: POOL_ABI,
          functionName: "getReserveNormalizedVariableDebt",
          args: [vault],
        }),
      ]);
      const [scaled, scaledDebt] = await Promise.all(
        [data.aTokenAddress, data.variableDebtTokenAddress].map(address =>
          sonic.readContract({ address, abi: POOL_ABI, functionName: "scaledTotalSupply" }),
        ),
      );
      const reserveFactorBps = (data.configuration >> 64n) & 0xffffn;
      const debtInterest = rayMul(scaledDebt ?? 0n, debtIndex) - rayMul(scaledDebt ?? 0n, data.variableBorrowIndex);
      const toTreasury = rayDiv(percentMul(debtInterest, reserveFactorBps), income);
      return rayMul((scaled ?? 0n) + data.accruedToTreasury + toTreasury, income);
    };
    const counts = await Promise.all(capped.map(read));
    capped.forEach((reserve, at) => {
      const counted = counts[at] ?? 0n;
      const minute = (BigInt(Math.ceil(reserve.supplyApyPercent * 1e6)) * counted) / (100n * 1_000_000n * 525_600n);
      expect(reserve.totalSupplied + minute, reserve.symbol).toBeGreaterThanOrEqual(counted);
    });
  });

  // Listed by the SDK with a vault the pool has no reserve for (gosodax/sodax-sdks#763): every prepare refuses them.
  // Exact, so a fix there, or another such token, shows here.
  const NO_RESERVE = ["0x1.icon bnUSD (legacy)", "near bnUSD", "sonic IbnUSD", "sonic RBNT"];

  it("has a reserve for every token the money market catalog lists, but the SDK's known gaps", () => {
    const vaults = new Set(reserves.map(reserve => reserve.vault.toLowerCase()));
    const missing = Object.entries(getMoneyMarketCatalog().tokens).flatMap(([chainKey, tokens]) =>
      tokens.flatMap(token => {
        const vault = vaultOf(chainKey, token.address);
        return vault && vaults.has(vault.toLowerCase()) ? [] : [`${chainKey} ${token.symbol}`];
      }),
    );
    expect(missing.sort()).toEqual(NO_RESERVE);
  });
});

describe("a borrower's position on the hub", () => {
  it("gives a recent borrower with debt a finite health factor and figures that agree", async () => {
    // Borrowers from the pool's own Borrow events of the last day: whoever still owes is read.
    const sonic = createPublicClient({ transport: http(spokeChainConfig.sonic.rpcUrl) });
    const toBlock = await sonic.getBlockNumber();
    const logs = await sonic.getLogs({
      address: moneyMarketConfig.lendingPool as `0x${string}`,
      event: BORROW,
      fromBlock: toBlock - SONIC_BLOCKS,
      toBlock,
    });
    const borrowers = [...new Set(logs.flatMap(log => (log.args.onBehalfOf ? [log.args.onBehalfOf] : [])))].slice(-5);
    if (borrowers.length === 0) throw new Error(`No borrow on the hub in ${SONIC_BLOCKS} blocks`);
    const summaries = await Promise.all(borrowers.map(wallet => mmUserSummary(wallet)));
    for (const summary of summaries) {
      for (const figure of [summary.collateralUsd, summary.debtUsd, summary.availableToBorrowUsd]) {
        expect(Number.isFinite(figure) && figure >= 0).toBe(true);
      }
      expect(summary.loanToValue).toBeLessThanOrEqual(summary.liquidationThreshold);
      expect(summary.liquidationThreshold).toBeLessThanOrEqual(1);
      if (summary.debtUsd === 0) continue;
      expect(summary.healthFactor).not.toBeNull();
      expect(Number.isFinite(summary.healthFactor) && (summary.healthFactor ?? 0) > 0).toBe(true);
      expect(summary.rows.some(row => row.borrowed > 0n)).toBe(true);
    }
    expect(summaries.some(summary => summary.debtUsd > 0)).toBe(true);
  });
});

describe("each chain's share of a vault", () => {
  it("reads every reserve's vault room and holdings as amounts", async () => {
    // One vault at a time: the public hub RPC drops some of ~45 reads sent at once.
    const shares = [];
    for (const reserve of reserves) shares.push(...(await vaultShares(reserve.vault)));
    expect(shares.some(share => share.supported)).toBe(true);
    for (const share of shares) {
      // A token the vault doesn't take reads as zeros, decimals included.
      if (share.supported) expect(share.decimals > 0 && share.decimals <= 36).toBe(true);
      expect(share.held).toBeGreaterThanOrEqual(0n);
      expect(share.room === null || share.room >= 0n).toBe(true);
    }
    // ~28 s live one vault at a time: past the config's 30 s on a slow day.
  }, 120_000);
});

describe("an EVM spoke's rate limit", () => {
  it("reads bnUSD's bucket on Arbitrum: a size, what is left of it, and a refill", async () => {
    const bnUsd = getMoneyMarketCatalog().tokens[ARBITRUM]?.find(token => token.symbol === "bnUSD");
    if (!bnUsd) throw new Error("bnUSD isn't listed on Arbitrum");
    const limit = await spokeRateLimit(ARBITRUM, bnUsd.address);
    expect(limit).not.toBeNull();
    if (!limit) return;
    expect(limit.max).toBeGreaterThan(0n);
    expect(limit.available).toBeLessThanOrEqual(limit.max);
    expect(limit.ratePerSecond).toBeGreaterThan(0n);
  });

  it("reads none on the hub, which has no spoke asset manager", async () => {
    expect(await spokeRateLimit("sonic", moneyMarketConfig.bnUSDVault)).toBeNull();
  });
});
