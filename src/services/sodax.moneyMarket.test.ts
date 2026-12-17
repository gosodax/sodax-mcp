import { readFileSync } from "node:fs";
import {
  EvmSpokeService,
  EvmVaultTokenService,
  MoneyMarketDataService,
  UiPoolDataProviderService,
  assetManagerAbi,
  erc20Abi,
  poolAbi,
  spokeAssetManagerAbi,
  vaultTokenAbi,
} from "@sodax/sdk";
import { hubConfig, moneyMarketConfig, spokeChainConfig } from "@sodax/types";
import {
  type AbiFunction,
  decodeAbiParameters,
  decodeFunctionData,
  parseAbi,
  parseAbiParameters,
  toFunctionSelector,
  toFunctionSignature,
} from "viem";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { logger } from "./logger.js";
import { MM_ACTIONS, type MmInAction, type MmOutAction } from "./moneyMarket/types.js";
import {
  type MmInParams,
  type MmOutParams,
  bridgeAmounts,
  buildMmDeposit,
  clearReservesSnapshot,
  encodeRecipient,
  initSodax,
  isHubWallet,
  mmInPayload,
  mmOutPayload,
  mmPoolAmount,
  mmPoolReserve,
  mmReserves,
  mmUserSummary,
  simulateHubTxs,
  simulateMmDeposit,
  simulateMmMessage,
  spokeClients,
  spokeRateLimit,
  tokenAllowance,
  vaultShares,
} from "./sodax.js";

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./moneyMarket/__fixtures__/${name}`, import.meta.url), "utf8"));

/** The SDK's raw answers from the live hub, cut to eight reserves. */
const RECORDED = fixture("sdk-reserves.json");
const GOLDEN = fixture("mm-payloads.json");

const USER = "0x000000000000000000000000000000000000dEaD";
const HUB_WALLET: string = GOLDEN.hubWallet;
const ARBITRUM = "0xa4b1.arbitrum";
const USDC = spokeChainConfig[ARBITRUM].supportedTokens.USDC;
const FAILED = "SDK call failed";

// viem's errors as the code tells them apart: by name, down the causes. The message is what must never get out.
const named = (name: string, cause?: Error) =>
  Object.assign(new Error("https://rpc.example/key123", { cause }), { name });
const requestFailed = () => named("ContractFunctionExecutionError", named("HttpRequestError"));
const reverted = () => named("ContractFunctionExecutionError", named("ContractFunctionRevertedError"));

// Only what the stubs replace: each takes one request object.
type Read = (request: never) => Promise<unknown>;
type Client = { multicall: Read; readContract: Read; call: Read; simulateCalls: Read };
/** The hub's client, the one every hub read here goes through. */
const hubClient = () =>
  (spokeClients() as unknown as { hubProvider: { publicClient: Client } }).hubProvider.publicClient;

/** The pool's reads answer from the recording; `reserves` replaces its reserves. */
function stubPool(reserves: unknown = RECORDED.reserves) {
  return {
    reserves: vi
      .spyOn(UiPoolDataProviderService.prototype, "getReservesHumanized")
      .mockResolvedValue(reserves as never),
    eModes: vi.spyOn(UiPoolDataProviderService.prototype, "getEModesHumanized").mockResolvedValue(RECORDED.eModes),
  };
}

/** The clock at the recording, plus `seconds`: interest is carried to "now", so the figures depend on it. */
function setClock(seconds = 0) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime((RECORDED.readAt + seconds) * 1000);
}

beforeAll(() => initSodax());

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  clearReservesSnapshot();
});

describe("mmReserves", () => {
  const bySymbol = async (symbol: string) => {
    const reserve = (await mmReserves()).find(candidate => candidate.symbol === symbol);
    if (!reserve) throw new Error(`no ${symbol}`);
    return reserve;
  };

  it("maps a reserve field by field: percent, basis points, vault token base units", async () => {
    setClock();
    stubPool();
    const usdc = await bySymbol("sodaUSDC");
    const raw = RECORDED.reserves.reservesData.find((reserve: { symbol: string }) => reserve.symbol === "sodaUSDC");
    expect(usdc).toMatchObject({
      vault: "0xabbb91c0617090f0028bdc27597cd0d038f3a833",
      symbol: "sodaUSDC",
      decimals: 18,
      ltvBps: 7500,
      liquidationThresholdBps: 8000,
      availableLiquidity: BigInt(raw.availableLiquidity),
      // The SDK gives caps in whole tokens.
      supplyCap: BigInt(raw.supplyCap) * 10n ** 18n,
      borrowCap: BigInt(raw.borrowCap) * 10n ** 18n,
      priceUsd: 1,
      frozen: false,
      paused: false,
      active: true,
      borrowingEnabled: true,
      collateral: true,
      eModes: [],
    });
    // Rates of a few percent a year, not fractions and not rays.
    expect(usdc.supplyApyPercent).toBeGreaterThan(1);
    expect(usdc.supplyApyPercent).toBeLessThan(usdc.borrowApyPercent);
    expect(usdc.borrowApyPercent).toBeLessThan(20);
    // Supplied is what is lent out plus what is left, in the same base units.
    expect(usdc.totalSupplied).toBe(usdc.totalBorrowed + usdc.availableLiquidity);
    expect(usdc.totalBorrowed).toBeGreaterThan(700_000n * 10n ** 18n);
    expect(usdc.totalSupplied).toBeLessThan(usdc.supplyCap as bigint);
  });

  it("takes bnUSD as the SDK merges its two reserves, with no read of its own", async () => {
    setClock();
    const pool = stubPool();
    const read = vi.spyOn(hubClient(), "multicall");
    const bnUsd = await bySymbol("bnUSD");
    const raw = RECORDED.reserves.reservesData.find((reserve: { symbol: string }) => reserve.symbol === "bnUSD");
    // The facilitator's room, as the SDK merged it in.
    expect(bnUsd).toMatchObject({
      vault: moneyMarketConfig.bnUSDVault.toLowerCase(),
      availableLiquidity: BigInt(raw.availableLiquidity),
    });
    expect(pool.reserves).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
  });

  it("maps a frozen reserve, and an e-mode category with its own figures", async () => {
    setClock();
    stubPool();
    expect(await bySymbol("sodasftUSD")).toMatchObject({
      symbol: "sodasftUSD",
      frozen: true,
      active: true,
      paused: false,
    });
    const categories = RECORDED.eModes as {
      id: number;
      eMode: { label: string; ltv: string; liquidationThreshold: string };
    }[];
    const modes = (await mmReserves()).flatMap(({ eModes }) => eModes);
    expect(modes.length).toBeGreaterThan(0);
    for (const mode of modes) {
      const category = categories.find(({ id }) => id === mode.categoryId)?.eMode;
      expect(mode).toMatchObject({
        label: category?.label,
        ltvBps: Number(category?.ltv),
        liquidationThresholdBps: Number(category?.liquidationThreshold),
      });
    }
  });

  it("takes each reserve's e-modes as the SDK formats them, by its own numbering", async () => {
    setClock();
    stubPool();
    const format = vi.spyOn(MoneyMarketDataService.prototype, "formatReservesUSD");
    const reserves = await mmReserves();
    const formatted = format.mock.results[0].value as { underlyingAsset: string; eModes: { id: number }[] }[];
    for (const reserve of reserves) {
      const given = formatted.find(entry => entry.underlyingAsset === reserve.vault)?.eModes.map(({ id }) => id);
      expect(reserve.eModes.map(({ categoryId }) => categoryId)).toEqual(given);
    }
    expect(reserves.some(({ eModes }) => eModes.length > 0)).toBe(true);
  });

  it("gives no cap as null and a reserve that backs nothing as not collateral", async () => {
    setClock();
    const reservesData = RECORDED.reserves.reservesData.map((reserve: { symbol: string }) =>
      reserve.symbol === "sodaUSDC"
        ? { ...reserve, supplyCap: "0", borrowCap: "0", baseLTVasCollateral: "0" }
        : reserve,
    );
    stubPool({ ...RECORDED.reserves, reservesData });
    expect(await bySymbol("sodaUSDC")).toMatchObject({
      supplyCap: null,
      borrowCap: null,
      ltvBps: 0,
      collateral: false,
    });
  });

  it("gives a price the oracle doesn't have as null", async () => {
    setClock();
    const reservesData = RECORDED.reserves.reservesData.map((reserve: { symbol: string }) =>
      reserve.symbol === "BNB" ? { ...reserve, priceInMarketReferenceCurrency: "0" } : reserve,
    );
    stubPool({ ...RECORDED.reserves, reservesData });
    expect((await bySymbol("BNB")).priceUsd).toBeNull();
    expect((await bySymbol("sodaUSDC")).priceUsd).toBe(1);
  });

  it("reads the pool once for calls within half a minute, mapped once, and again after", async () => {
    setClock();
    const pool = stubPool();
    const [first, second] = await Promise.all([mmReserves(), mmReserves()]);
    setClock(29);
    expect(await mmReserves()).toBe(first);
    expect(second).toBe(first);
    expect(pool.reserves).toHaveBeenCalledTimes(1);
    setClock(31);
    expect(await mmReserves()).not.toBe(first);
    expect(pool.reserves).toHaveBeenCalledTimes(2);
  });

  it("shares its read with a position read within that half minute", async () => {
    setClock();
    const pool = stubPool();
    vi.spyOn(UiPoolDataProviderService.prototype, "getUserReservesHumanized").mockResolvedValue(
      RECORDED.users.none.answer,
    );
    await mmReserves();
    await mmUserSummary(USER);
    expect(pool.reserves).toHaveBeenCalledTimes(1);
  });

  it("fails as a bare error when a read fails", async () => {
    setClock();
    stubPool().eModes.mockRejectedValue(requestFailed());
    await expect(mmReserves()).rejects.toThrow(new Error(FAILED));
  });
});

describe("mmUserSummary", () => {
  const stubUser = (name: "debt" | "eMode" | "none") =>
    vi
      .spyOn(UiPoolDataProviderService.prototype, "getUserReservesHumanized")
      .mockResolvedValue(RECORDED.users[name].answer);
  /** The aToken balances on the last block, `balance` each; by default more than any row carries, so none is capped. */
  const stubBalances = (balance = 2n ** 128n) =>
    vi
      .spyOn(hubClient(), "multicall")
      .mockImplementation(async (call: { contracts: unknown[] }) => call.contracts.map(() => balance));

  it("gives a wallet with debt its health factor, totals and rows", async () => {
    setClock(100);
    stubPool();
    stubBalances();
    const read = stubUser("debt");
    const { hubWallet } = RECORDED.users.debt;
    const summary = await mmUserSummary(hubWallet);
    expect(read).toHaveBeenCalledWith(hubWallet);
    expect(summary).toMatchObject({
      hubWallet,
      eModeCategoryId: 0,
      liquidationThreshold: 0.8,
      availableToBorrowUsd: 0,
    });
    expect(summary.rows).toHaveLength(1);
    const [row] = summary.rows;
    expect(row).toMatchObject({
      vault: "0x21685e341de7844135329914be6bd8d16982d834",
      symbol: "sodaSODA",
      decimals: 18,
      usedAsCollateral: true,
    });
    // About 5,396 SODA supplied and 2,148 borrowed, in base units, with their USD at the reserve's price.
    expect(row.supplied / 10n ** 18n).toBe(5396n);
    expect(row.borrowed / 10n ** 18n).toBe(2147n);
    expect(row.suppliedUsd).toBeCloseTo(summary.collateralUsd, 9);
    expect(row.borrowedUsd).toBeCloseTo(summary.debtUsd, 9);
    // Collateral at its threshold over debt.
    expect(summary.healthFactor).toBeCloseTo((summary.collateralUsd * 0.8) / summary.debtUsd, 6);
    expect(summary.healthFactor).toBeCloseTo(2.01, 2);
  });

  it("caps what is supplied at the aToken's balance on the last block, which the clock runs ahead of", async () => {
    setClock(100);
    stubPool();
    stubUser("debt");
    const { hubWallet } = RECORDED.users.debt;
    const balances = stubBalances();
    const [projected] = (await mmUserSummary(hubWallet)).rows;
    const { aTokenAddress } = RECORDED.reserves.reservesData.find(
      (reserve: { underlyingAsset: string }) => reserve.underlyingAsset.toLowerCase() === projected.vault,
    );
    expect(balances).toHaveBeenCalledWith(
      expect.objectContaining({
        contracts: [expect.objectContaining({ address: aTokenAddress, functionName: "balanceOf", args: [hubWallet] })],
      }),
    );
    balances.mockImplementation(async () => [projected.supplied - 1n]);
    const [capped] = (await mmUserSummary(hubWallet)).rows;
    expect(capped).toEqual({ ...projected, supplied: projected.supplied - 1n });
  });

  it("gives no health factor to a wallet with no debt, and reads no balance", async () => {
    setClock(200);
    stubPool();
    stubUser("none");
    const balances = stubBalances();
    expect(await mmUserSummary(USER)).toEqual({
      hubWallet: USER,
      healthFactor: null,
      collateralUsd: 0,
      debtUsd: 0,
      availableToBorrowUsd: 0,
      liquidationThreshold: 0,
      loanToValue: 0,
      eModeCategoryId: 0,
      rows: [],
    });
    expect(balances).not.toHaveBeenCalled();
  });

  it("keeps the wallet's e-mode category, whose figures replace the reserves' own", async () => {
    setClock(300);
    stubPool();
    stubBalances();
    stubUser("eMode");
    const summary = await mmUserSummary(RECORDED.users.eMode.hubWallet);
    // wstETH alone is 0.785 and 0.81; "ETH Staking" makes them 0.95 and 0.97.
    expect(summary).toMatchObject({ eModeCategoryId: 1, loanToValue: 0.95, liquidationThreshold: 0.97 });
    expect(summary.rows.map(row => [row.symbol, row.supplied > 0n, row.borrowed > 0n, row.usedAsCollateral])).toEqual([
      ["sodaETH", false, true, false],
      ["wstETH", true, false, true],
    ]);
    expect(summary.healthFactor).toBeCloseTo((summary.collateralUsd * 0.97) / summary.debtUsd, 6);
    expect(summary.healthFactor).toBeCloseTo(1.21, 2);
  });

  it("reads the reserves once for positions read within half a minute", async () => {
    setClock(400);
    const pool = stubPool();
    stubUser("none");
    await mmUserSummary(USER);
    setClock(429);
    await mmUserSummary(USER);
    expect(pool.reserves).toHaveBeenCalledTimes(1);
    setClock(431);
    await mmUserSummary(USER);
    expect(pool.reserves).toHaveBeenCalledTimes(2);
  });

  it("fails as a bare error when either read fails, and doesn't keep a failed reserves read", async () => {
    setClock(500);
    const pool = stubPool();
    stubUser("none").mockRejectedValueOnce(requestFailed());
    await expect(mmUserSummary(USER)).rejects.toThrow(new Error(FAILED));

    setClock(600);
    pool.reserves.mockRejectedValueOnce(requestFailed());
    await expect(mmUserSummary(USER)).rejects.toThrow(new Error(FAILED));
    expect((await mmUserSummary(USER)).healthFactor).toBeNull();

    stubUser("debt");
    stubBalances().mockRejectedValueOnce(requestFailed());
    await expect(mmUserSummary(RECORDED.users.debt.hubWallet)).rejects.toThrow(new Error(FAILED));
  });
});

describe("isHubWallet", () => {
  const ADDRESS = `0x${"c".repeat(40)}`;
  const answers = (answer: unknown) =>
    vi.spyOn(hubClient(), "multicall").mockImplementation(async () => [answer] as never);

  it("is one whose beacon is the wallet factory, or the wallet router for a Sonic address's", async () => {
    const read = answers({ status: "success", result: hubConfig.addresses.hubWallet.toLowerCase() });
    expect(await isHubWallet(ADDRESS)).toBe(true);
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ contracts: [expect.objectContaining({ address: ADDRESS, functionName: "beacon" })] }),
    );
    answers({ status: "success", result: spokeChainConfig.sonic.addresses.walletRouter });
    expect(await isHubWallet(ADDRESS)).toBe(true);
  });

  it("isn't one with another beacon, or none: an account, or a contract without it", async () => {
    answers({ status: "success", result: USER });
    expect(await isHubWallet(ADDRESS)).toBe(false);
    answers({ status: "failure", error: reverted() });
    expect(await isHubWallet(ADDRESS)).toBe(false);
  });

  it("fails as a bare error when the read fails: never a wallet", async () => {
    vi.spyOn(hubClient(), "multicall").mockRejectedValue(requestFailed());
    await expect(isHubWallet(ADDRESS)).rejects.toThrow(new Error(FAILED));
  });
});

describe("vaultShares", () => {
  const MAX_UINT256 = 2n ** 256n - 1n;
  const money = Object.values(spokeChainConfig).flatMap(config =>
    Object.values(config.supportedTokens as Record<string, { chainKey: string; hubAsset: string; vault: string }>),
  );
  const hubAssetOn = (chainKey: string) => {
    const token = money.find(candidate => candidate.chainKey === chainKey && candidate.vault === USDC.vault);
    if (!token) throw new Error(`no USDC on ${chainKey}`);
    return token.hubAsset;
  };

  /** The vault answers `[decimals, maxDeposit, isSupported]` per hub asset (others: 6, 100, true) and holds `held`. */
  function stubVault(infos: Record<string, [number, bigint, boolean]>, held: Record<string, bigint>) {
    const multicall = vi
      .spyOn(hubClient(), "multicall")
      .mockImplementation(async (call: { contracts: { args: [string] }[] }) =>
        call.contracts.map(({ args: [asset] }) => {
          const [decimals, maxDeposit, isSupported] = infos[asset] ?? [6, 100n, true];
          return [decimals, 0n, 0n, maxDeposit, isSupported];
        }),
      );
    const readContract = vi
      .spyOn(hubClient(), "readContract")
      .mockResolvedValue([Object.keys(held), Object.values(held)]);
    return { multicall, readContract };
  }

  it("gives each chain's token its room under the cap and what the vault holds of it", async () => {
    const [arbitrum, bsc, redbelly, stellar, solana] = [ARBITRUM, "0x38.bsc", "redbelly", "stellar", "solana"].map(
      hubAssetOn,
    );
    const { multicall, readContract } = stubVault(
      {
        [arbitrum]: [6, 150_000_000_000n, true],
        [bsc]: [18, 5n * 10n ** 18n, true],
        // Over its cap, no cap at all, and not taken.
        [redbelly]: [6, 50n, true],
        [stellar]: [7, MAX_UINT256, true],
        [solana]: [6, 500n, false],
      },
      { [arbitrum]: 20_000_000_000n, [bsc]: 2n * 10n ** 18n, [redbelly]: 86n, [stellar]: 9n },
    );
    const shares = await vaultShares(USDC.vault);
    const on = (chainKey: string) => shares.find(share => share.chainKey === chainKey);

    expect(on(ARBITRUM)).toEqual({
      chainKey: ARBITRUM,
      token: USDC.address,
      hubAsset: arbitrum,
      decimals: 6,
      supported: true,
      room: 130_000_000_000n,
      held: 20_000_000_000n,
    });
    expect(on("0x38.bsc")).toMatchObject({ decimals: 18, room: 3n * 10n ** 18n, held: 2n * 10n ** 18n });
    expect(on("redbelly")).toMatchObject({ room: 0n, held: 86n });
    expect(on("stellar")).toMatchObject({ decimals: 7, room: null, held: 9n });
    // Not among the vault's reserves: it holds none.
    expect(on("solana")).toMatchObject({ supported: false, room: 500n, held: 0n });
    // One row per chain token of the vault; the vault token itself, which Sonic lists, is not one.
    expect(shares.some(share => share.hubAsset.toLowerCase() === USDC.vault.toLowerCase())).toBe(false);
    expect(shares.filter(share => share.chainKey === "sonic")).toHaveLength(1);
    expect(new Set(shares.map(share => share.chainKey)).size).toBeGreaterThan(15);
    // One read: the two calls go out together.
    expect(multicall).toHaveBeenCalledTimes(1);
    expect(readContract).toHaveBeenCalledTimes(1);
  });

  it("answers a vault no token maps to without a read", async () => {
    const { multicall } = stubVault({}, {});
    expect(await vaultShares(USER)).toEqual([]);
    expect(multicall).not.toHaveBeenCalled();
  });

  it("fails as a bare error, never as nothing held", async () => {
    stubVault({}, {}).readContract.mockRejectedValue(requestFailed());
    await expect(vaultShares(USDC.vault)).rejects.toThrow(new Error(FAILED));
    vi.spyOn(EvmVaultTokenService, "getTokenInfos").mockRejectedValue(requestFailed());
    await expect(vaultShares(USDC.vault)).rejects.toThrow(new Error(FAILED));
  });
});

describe("spokeRateLimit", () => {
  const CONTRACT = "0x00000000000000000000000000000000000000aa";
  // A spoke no other test here reads: its contract's address isn't held yet.
  const COLD_CHAIN = "0x89.polygon";

  /** A spoke client whose asset manager names `contract` (or fails with it, if an error). */
  function stubSpoke(contract: string | Error = CONTRACT) {
    const getter = vi.fn(async () => {
      if (contract instanceof Error) throw contract;
      return contract;
    });
    const tokenRead = vi.fn(async (call: { address: string; functionName: string; args: [string] }) =>
      call.functionName === "getAvailable" ? 7_000n : [3n, 1_796_000_000n, 6_500n, 10_000n],
    );
    const readContract = vi.fn(async (call: { address: string; functionName: string; args: [string] }) =>
      call.functionName === "rateLimit" ? getter() : tokenRead(call),
    );
    const client = vi.spyOn(EvmSpokeService.prototype, "getPublicClient").mockReturnValue({ readContract } as never);
    return { readContract, getter, tokenRead, client };
  }

  it("reads what can leave now, the bucket's size and its refill from the asset manager's rate limit contract", async () => {
    const { readContract, getter, tokenRead, client } = stubSpoke();
    expect(await spokeRateLimit(ARBITRUM, USDC.address)).toEqual({
      available: 7_000n,
      max: 10_000n,
      ratePerSecond: 3n,
    });
    expect(client).toHaveBeenCalledWith(ARBITRUM);
    expect(readContract.mock.calls[0][0]).toMatchObject({
      address: spokeChainConfig[ARBITRUM].addresses.assetManager,
      functionName: "rateLimit",
    });
    expect(tokenRead.mock.calls.map(([call]) => [call.address, call.functionName, call.args])).toEqual([
      [CONTRACT, "getAvailable", [USDC.address]],
      [CONTRACT, "tokenConfigs", [USDC.address]],
    ]);

    // The contract's address is read once per chain.
    await spokeRateLimit(ARBITRUM, USDC.address);
    expect(getter).toHaveBeenCalledTimes(1);
    expect(tokenRead).toHaveBeenCalledTimes(4);
  });

  it("reads the contract's address once for calls that arrive together", async () => {
    const { getter, tokenRead } = stubSpoke();
    await Promise.all([spokeRateLimit(COLD_CHAIN, USER), spokeRateLimit(COLD_CHAIN, USER)]);
    expect(getter).toHaveBeenCalledTimes(1);
    expect(tokenRead).toHaveBeenCalledTimes(4);
  });

  it("is null without a read where there is no EVM spoke: the hub, another family, an unknown chain", async () => {
    const { client } = stubSpoke();
    expect(await spokeRateLimit("sonic", USER)).toBeNull();
    expect(await spokeRateLimit("solana", USER)).toBeNull();
    expect(await spokeRateLimit("near", USER)).toBeNull();
    expect(await spokeRateLimit("nowhere", USER)).toBeNull();
    expect(client).not.toHaveBeenCalled();
  });

  it("is null when the asset manager has no such getter or names no contract, and asks again next time", async () => {
    const refused = stubSpoke(reverted());
    expect(await spokeRateLimit("0x2105.base", USER)).toBeNull();
    expect(refused.tokenRead).not.toHaveBeenCalled();

    const unset = stubSpoke(`0x${"0".repeat(40)}`);
    expect(await spokeRateLimit("0x2105.base", USER)).toBeNull();
    expect(unset.getter).toHaveBeenCalledTimes(1);
    expect(unset.tokenRead).not.toHaveBeenCalled();
  });

  it("fails as a bare error when a read fails, the getter's included", async () => {
    stubSpoke(requestFailed());
    await expect(spokeRateLimit("0xa.optimism", USER)).rejects.toThrow(new Error(FAILED));

    stubSpoke().tokenRead.mockRejectedValue(reverted());
    await expect(spokeRateLimit("0xa.optimism", USER)).rejects.toThrow(new Error(FAILED));
  });
});

describe("tokenAllowance", () => {
  it("reads the allowance on the chain's own client, the hub's for the hub", async () => {
    const readContract = vi.fn(async (_call: { address: string; functionName: string; args: string[] }) => 5n);
    vi.spyOn(EvmSpokeService.prototype, "getPublicClient").mockReturnValue({ readContract } as never);
    expect(await tokenAllowance(ARBITRUM, USDC.address, USER, HUB_WALLET)).toBe(5n);
    expect(readContract.mock.calls[0][0]).toMatchObject({
      address: USDC.address,
      functionName: "allowance",
      args: [USER, HUB_WALLET],
    });

    const hub = vi.spyOn(hubClient(), "readContract").mockResolvedValue(9n);
    expect(await tokenAllowance("sonic", USDC.address, USER, HUB_WALLET)).toBe(9n);
    expect(hub).toHaveBeenCalledTimes(1);
    expect(readContract).toHaveBeenCalledTimes(1);
  });

  it("fails as a bare error, never as no allowance", async () => {
    const readContract = vi.fn().mockRejectedValue(requestFailed());
    vi.spyOn(EvmSpokeService.prototype, "getPublicClient").mockReturnValue({ readContract } as never);
    await expect(tokenAllowance(ARBITRUM, USDC.address, USER, HUB_WALLET)).rejects.toThrow(new Error(FAILED));
  });
});

/** A hub wallet's call list, decoded: each call's target, value, function and arguments. */
function decodeCalls(payload: string) {
  // Every function a money market call list may call. Listed by contract, so a new one fails the decode.
  const items: readonly { type: string }[] = [...erc20Abi, ...vaultTokenAbi, ...poolAbi, ...assetManagerAbi];
  const functions = items.filter((item): item is AbiFunction => item.type === "function");
  const text = (value: unknown): unknown =>
    typeof value === "bigint" ? value.toString() : Array.isArray(value) ? value.map(text) : value;
  const [calls] = decodeAbiParameters(
    [
      {
        type: "tuple[]",
        components: [
          { name: "address", type: "address" },
          { name: "value", type: "uint256" },
          { name: "data", type: "bytes" },
        ],
      },
    ],
    payload as `0x${string}`,
  );
  return calls.map(call => {
    const item = functions.find(candidate => toFunctionSelector(candidate) === call.data.slice(0, 10));
    if (!item) throw new Error(`unknown function ${call.data.slice(0, 10)}`);
    const { args = [] } = decodeFunctionData({ abi: [item], data: call.data });
    return { to: call.address, value: call.value.toString(), function: toFunctionSignature(item), args: text(args) };
  });
}

/** A recorded case: its inputs as JSON holds them (the amount as a string), the payload and its calls. */
interface GoldenCase {
  name: string;
  action: MmInAction | MmOutAction;
  params: Record<string, string>;
  payload: string;
  calls: unknown[];
}

const inParams = (golden: GoldenCase, amount = BigInt(golden.params.amount)) =>
  ({ ...golden.params, amount }) as unknown as MmInParams;
const outParams = (golden: GoldenCase, amount = BigInt(golden.params.amount)) =>
  ({ ...golden.params, amount }) as unknown as MmOutParams;

const build = (golden: GoldenCase) =>
  golden.action === "supply" || golden.action === "repay"
    ? mmInPayload(golden.action, inParams(golden))
    : mmOutPayload(golden.action, outParams(golden));

describe("mmInPayload and mmOutPayload", () => {
  const cases: GoldenCase[] = GOLDEN.cases;

  it("covers every action, and a payout to another chain for the two that pay out, off EVM too", () => {
    expect(cases.map(golden => golden.name)).toEqual([
      "supply",
      "repay",
      "withdraw to the same chain",
      "withdraw to another chain",
      "borrow to the same chain",
      "borrow to another chain",
      "withdraw to Stellar",
    ]);
  });

  // The recipient goes out as the hub's asset manager takes one for that chain: a Solana key's 32 bytes, a Stellar
  // account as its 44-byte address value. Real withdraws to both carry these forms.
  it.each([
    ["withdraw to another chain", "solana", 32],
    ["withdraw to Stellar", "stellar", 44],
  ])("%s pays the recipient as %s spells one for the hub", (name, chainKey, bytes) => {
    const golden = cases.find(candidate => candidate.name === name) as GoldenCase;
    expect(golden.params.dstChainKey).toBe(chainKey);
    const transfer = decodeCalls(golden.payload).at(-1);
    expect(transfer?.function).toBe("transfer(address,bytes,uint256,bytes)");
    const [, recipient, amount] = transfer?.args as string[];
    expect(recipient).toBe(encodeRecipient(chainKey, golden.params.dstAddress));
    expect(recipient).toHaveLength(2 + 2 * bytes);
    expect(amount).toBe(golden.params.amount);
  });

  it.each(cases)("$name: the SDK builds the recorded call list, call for call", golden => {
    const payload = build(golden);
    expect(payload).toBe(golden.payload);
    expect(decodeCalls(payload as string)).toEqual(golden.calls);
  });

  // Spelled out here too, so the fixture can't be re-recorded into something else unnoticed.
  it("a supply approves and deposits into the vault, then approves and supplies the pool for the hub wallet", () => {
    const pool = "0x553434896D39F867761859D0FE7189d2Af70514E";
    expect(decodeCalls(cases[0].payload)).toEqual([
      { to: USDC.hubAsset, value: "0", function: "approve(address,uint256)", args: [USDC.vault, "1000000"] },
      { to: USDC.vault, value: "0", function: "deposit(address,uint256)", args: [USDC.hubAsset, "1000000"] },
      { to: USDC.vault, value: "0", function: "approve(address,uint256)", args: [pool, "1000000000000000000"] },
      {
        to: pool,
        value: "0",
        function: "supply(address,uint256,address,uint16)",
        args: [USDC.vault, "1000000000000000000", HUB_WALLET, 0],
      },
    ]);
  });

  it("a borrow draws on the hub wallet at the variable rate and pays the recipient through the asset manager", () => {
    const calls = decodeCalls(cases[4].payload);
    expect(calls.map(call => call.function)).toEqual([
      "borrow(address,uint256,uint256,uint16,address)",
      "withdraw(address,uint256)",
      "transfer(address,bytes,uint256,bytes)",
    ]);
    expect(calls[0].args).toEqual([USDC.vault, "1000000000000000000", "2", 0, HUB_WALLET]);
    // Out in the chain token's own units, to the recipient as the chain spells it.
    expect(calls[2].args).toEqual([USDC.hubAsset, USER.toLowerCase(), "1000000", "0x"]);
  });

  it("a borrow with a partner fee pays the partner its share in vault tokens, and the recipient the rest", () => {
    const partnerFee = { address: `0x${"f".repeat(40)}`, bps: 100 };
    const params = { ...outParams(cases[4]), partnerFee };
    const calls = decodeCalls(mmOutPayload("borrow", params) as string);
    expect(calls.map(call => call.function)).toEqual([
      "borrow(address,uint256,uint256,uint16,address)",
      "transfer(address,uint256)",
      "withdraw(address,uint256)",
      "transfer(address,bytes,uint256,bytes)",
    ]);
    expect(calls[1].to).toBe(USDC.vault);
    expect((calls[1].args as string[]).map(String).map(arg => arg.toLowerCase())).toEqual([
      partnerFee.address,
      "10000000000000000",
    ]);
    expect(calls[3].args).toEqual([USDC.hubAsset, USER.toLowerCase(), "990000", "0x"]);
    // What prepare says is received: the bridge's maths give the payout the call list makes.
    const paidOut = { chainKey: ARBITRUM, address: USDC.address };
    expect(bridgeAmounts(1_000_000n, paidOut, paidOut, partnerFee).delivered).toBe(990_000n);
    // A withdraw takes no fee, whatever it is given.
    expect(mmOutPayload("withdraw", params)).toBe(mmOutPayload("withdraw", outParams(cases[4])));
  });

  it("is undefined for a token the money market doesn't list, a recipient it can't encode, an unknown chain", () => {
    const supply = inParams(cases[0], 1n);
    const borrow = outParams(cases[4], 1n);
    expect(mmInPayload("supply", { ...supply, token: USER })).toBeUndefined();
    expect(mmInPayload("repay", { ...supply, srcChainKey: "nowhere" })).toBeUndefined();
    expect(mmOutPayload("borrow", { ...borrow, token: USER })).toBeUndefined();
    expect(mmOutPayload("withdraw", { ...borrow, dstAddress: "not an address" })).toBeUndefined();
    expect(mmOutPayload("withdraw", { ...borrow, dstChainKey: "solana" })).toBeUndefined();
  });
});

describe("mmPoolReserve and mmPoolAmount", () => {
  const POOL_CALL = /^(supply|withdraw|borrow|repay)\(/;
  /** The reserve and amount of the one pool call in a call list. */
  const poolCall = (payload: string | undefined) => {
    const pool = decodeCalls(payload as string).filter(
      call => call.to.toLowerCase() === moneyMarketConfig.lendingPool.toLowerCase() && POOL_CALL.test(call.function),
    );
    expect(pool).toHaveLength(1);
    const [reserve, amount] = pool[0].args as [string, string];
    return { reserve, amount: BigInt(amount) };
  };

  // bnUSD is the one reserve whose borrow and repay go to another reserve, its debt one.
  it.each(["USDC", "bnUSD"] as const)(
    "are the reserve and amount the pool call of each %s call list the SDK builds names",
    symbol => {
      const { address } = spokeChainConfig[ARBITRUM].supportedTokens[symbol];
      const token = { chainKey: ARBITRUM, address };
      const amount = 1_000_000n;
      for (const action of MM_ACTIONS) {
        const payload =
          action === "supply" || action === "repay"
            ? mmInPayload(action, { srcChainKey: ARBITRUM, token: address, amount, hubWallet: HUB_WALLET })
            : mmOutPayload(action, {
                hubWallet: HUB_WALLET,
                dstChainKey: ARBITRUM,
                dstAddress: USER,
                token: address,
                amount,
              });
        const pool = poolCall(payload);
        expect(pool.reserve.toLowerCase()).toBe(mmPoolReserve(action, token).toLowerCase());
        expect(pool.amount).toBe(mmPoolAmount(token, amount));
      }
    },
  );

  it("is a borrow's whole amount with a partner fee: the fee comes out of the payout after", () => {
    const token = { chainKey: ARBITRUM, address: USDC.address };
    const amount = 1_000_000n;
    const payload = mmOutPayload("borrow", {
      hubWallet: HUB_WALLET,
      dstChainKey: ARBITRUM,
      dstAddress: USER,
      token: USDC.address,
      amount,
      partnerFee: { address: `0x${"f".repeat(40)}`, bps: 100 },
    });
    expect(poolCall(payload).amount).toBe(mmPoolAmount(token, amount));
  });
});

describe("buildMmDeposit", () => {
  const payload: string = GOLDEN.cases[0].payload;
  const deposit = {
    srcChainKey: ARBITRUM,
    srcAddress: USER,
    token: USDC.address,
    amount: 1_000_000n,
    hubWallet: HUB_WALLET,
    payload,
  };

  it("is the asset manager's transfer of the token to the hub wallet, carrying the call list", async () => {
    const tx = await buildMmDeposit(deposit);
    expect(tx).toMatchObject({ to: spokeChainConfig[ARBITRUM].addresses.assetManager, value: 0n });
    const { functionName, args } = decodeFunctionData({ abi: spokeAssetManagerAbi, data: tx?.data as `0x${string}` });
    expect(functionName).toBe("transfer");
    // The recipient goes as bytes, lowercased.
    expect(args).toEqual([USDC.address, HUB_WALLET.toLowerCase(), 1_000_000n, payload]);
  });

  it("sends a native token as the transaction's value", async () => {
    const native = spokeChainConfig[ARBITRUM].nativeToken;
    expect(await buildMmDeposit({ ...deposit, token: native, amount: 7n })).toMatchObject({ value: 7n });
  });

  it("is undefined from a chain the SDK's EVM builder can't build for", async () => {
    expect(await buildMmDeposit({ ...deposit, srcChainKey: "solana" })).toBeUndefined();
  });

  describe("from Sonic", () => {
    const { walletRouter, wrappedSonic } = spokeChainConfig.sonic.addresses;
    const SONIC_USDC = "0x29219dd400f2Bf60E5a23d13Be72B486D4038894";
    const ROUTE = parseAbi(["function route((address addr, uint256 value, bytes data)[] calls) payable"]);
    const hub = { ...deposit, srcChainKey: "sonic", token: SONIC_USDC };
    const listed = () =>
      decodeAbiParameters(
        parseAbiParameters("(address addr, uint256 value, bytes data)[]"),
        payload as `0x${string}`,
      )[0];
    const routed = (data: string) => decodeFunctionData({ abi: ROUTE, data: data as `0x${string}` }).args[0];

    // The SDK's own build, taken as it is: these pin what it is, as the spoke's deposit is taken.
    it("is the wallet router pulling the token into the hub wallet, then running the call list, from the sender", async () => {
      const tx = await buildMmDeposit(hub);
      expect(tx).toMatchObject({ to: walletRouter, value: 0n });
      const [pull, ...calls] = routed(tx?.data ?? "");
      expect(pull).toMatchObject({ addr: SONIC_USDC, value: 0n });
      expect(decodeFunctionData({ abi: erc20Abi, data: pull.data })).toEqual({
        functionName: "transferFrom",
        args: [USER, HUB_WALLET, 1_000_000n],
      });
      expect(calls).toEqual(listed());
    });

    it("wraps the native coin first, paid by the transaction's value", async () => {
      const tx = await buildMmDeposit({ ...hub, token: spokeChainConfig.sonic.nativeToken, amount: 7n });
      expect(tx).toMatchObject({ to: walletRouter, value: 7n });
      const [wrap, ...calls] = routed(tx?.data ?? "");
      expect(wrap).toEqual({ addr: wrappedSonic, value: 7n, data: toFunctionSelector("deposit()") });
      expect(calls).toEqual(listed());
    });

    it("is undefined when the SDK throws", async () => {
      vi.spyOn(spokeClients().sonic, "deposit").mockRejectedValue(new Error(FAILED));
      expect(await buildMmDeposit(hub)).toBeUndefined();
    });
  });
});

describe("simulateHubTxs", () => {
  const tx = { to: spokeChainConfig.sonic.addresses.walletRouter, value: 0n, data: "0x65a3b0a5" };
  const approve = { to: USDC.address, value: 0n, data: "0x095ea7b3" };

  it("is an eth_call of a lone transaction from its sender: a yes when it returns", async () => {
    const call = vi.spyOn(hubClient(), "call").mockResolvedValue({ data: "0x" } as never);
    expect(await simulateHubTxs(USER, [tx])).toBe(true);
    expect(call).toHaveBeenCalledWith({ account: USER, ...tx });
  });

  it("is a no when the hub reverts it", async () => {
    vi.spyOn(hubClient(), "call").mockRejectedValue(named("CallExecutionError", named("ExecutionRevertedError")));
    expect(await simulateHubTxs(USER, [tx])).toBe(false);
  });

  it("fails as a bare error when the call can't be made", async () => {
    vi.spyOn(hubClient(), "call").mockRejectedValue(requestFailed());
    const error = await simulateHubTxs(USER, [tx]).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain("rpc.example");
  });

  // An approve the route pulls on isn't mined yet: both run in one eth_simulateV1, in order.
  it("runs an approve and the route in order: a yes only when each succeeds", async () => {
    const results = (...statuses: string[]) => ({ results: statuses.map(status => ({ status })) }) as never;
    const simulateCalls = vi.spyOn(hubClient(), "simulateCalls").mockResolvedValue(results("success", "success"));
    expect(await simulateHubTxs(USER, [approve, tx])).toBe(true);
    expect(simulateCalls).toHaveBeenCalledWith({ account: USER, calls: [approve, tx] });
    simulateCalls.mockResolvedValue(results("success", "failure"));
    expect(await simulateHubTxs(USER, [approve, tx])).toBe(false);
    simulateCalls.mockResolvedValue(results("success"));
    expect(await simulateHubTxs(USER, [approve, tx])).toBe(false);
  });

  // As viem throws them (live: a stub RPC answering -32601, -32004 and -32000 to eth_simulateV1).
  const rpcError = (name: string, code: number) => Object.assign(named(name), { code });

  it.each([
    ["MethodNotFoundRpcError", -32601],
    ["MethodNotSupportedRpcError", -32004],
  ])("is unknown where the RPC doesn't serve eth_simulateV1 (%s), logged as such", async (name, code) => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    vi.spyOn(hubClient(), "simulateCalls").mockRejectedValue(rpcError(name, code));
    expect(await simulateHubTxs(USER, [approve, tx])).toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ "error.type": name }), expect.any(String));
    expect(JSON.stringify(error.mock.calls)).not.toContain("rpc.example");
  });

  it("fails as a bare error when the RPC can't run them otherwise, logged under the cause's name", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    vi.spyOn(hubClient(), "simulateCalls").mockRejectedValue(rpcError("InvalidInputRpcError", -32000));
    const error = await simulateHubTxs(USER, [approve, tx]).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain("rpc.example");
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ "sdk.call": "hub simulation", "error.type": "InvalidInputRpcError" }),
      "Chain read",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("rpc.example");
  });

  it("never reads a lone eth_call's missing method as eth_simulateV1's", async () => {
    vi.spyOn(hubClient(), "call").mockRejectedValue(rpcError("MethodNotFoundRpcError", -32601));
    await expect(simulateHubTxs(USER, [tx])).rejects.toThrow();
  });
});

describe("the hub simulations", () => {
  const payload: string = GOLDEN.cases[0].payload;
  const deposit = {
    srcChainKey: ARBITRUM,
    srcAddress: USER,
    token: USDC.address,
    amount: 1_000_000n,
    hubWallet: HUB_WALLET,
    payload,
  };
  const message = { srcChainKey: ARBITRUM, srcAddress: USER, hubWallet: HUB_WALLET, payload: GOLDEN.cases[4].payload };
  const stubCall = () => vi.spyOn(hubClient(), "call");
  // The hub's simulation ends in this revert when the calls ran: the SDK's yes.
  const completed = () =>
    named("CallExecutionError", Object.assign(named("ExecutionRevertedError"), { message: "Simulation completed" }));
  const completedCall = () => Object.assign(completed(), { message: "reverted: Simulation completed" });

  it.each([
    ["a deposit", () => simulateMmDeposit(deposit), "0x60c5681bD1DB4e50735c4cA3386005A4BA4937C0"],
    ["a message", () => simulateMmMessage(message), HUB_WALLET],
  ])("%s: yes when the hub ran the calls, on the contract that would receive them", async (_name, simulate, target) => {
    const call = stubCall().mockRejectedValue(completedCall());
    expect(await simulate()).toBe(true);
    expect(call).toHaveBeenCalledTimes(1);
    expect((call.mock.calls[0] as unknown as [{ to: string }])[0].to).toBe(target);
  });

  it.each([
    ["a deposit", () => simulateMmDeposit(deposit)],
    ["a message", () => simulateMmMessage(message)],
  ])("%s: no when the hub didn't run them, whether it returned or reverted on its own", async (_name, simulate) => {
    const call = stubCall().mockResolvedValue({ data: "0x" });
    expect(await simulate()).toBe(false);
    call.mockRejectedValue(named("CallExecutionError", named("ExecutionRevertedError")));
    expect(await simulate()).toBe(false);
  });

  it.each([
    ["a deposit", () => simulateMmDeposit(deposit)],
    ["a message", () => simulateMmMessage(message)],
  ])("%s: a simulation that couldn't run throws, it is not a no", async (_name, simulate) => {
    const call = stubCall().mockRejectedValue(named("CallExecutionError", named("HttpRequestError")));
    await expect(simulate()).rejects.toThrow(new Error(FAILED));
    call.mockRejectedValue(named("TimeoutError"));
    await expect(simulate()).rejects.toThrow(new Error(FAILED));
  });

  it("throws for a deposit from the hub, which the SDK doesn't simulate, and for params it can't encode", async () => {
    const call = stubCall();
    await expect(simulateMmDeposit({ ...deposit, srcChainKey: "sonic" })).rejects.toThrow(new Error(FAILED));
    await expect(simulateMmMessage({ ...message, srcChainKey: "nowhere" })).rejects.toThrow(new Error(FAILED));
    expect(call).not.toHaveBeenCalled();
  });
});
