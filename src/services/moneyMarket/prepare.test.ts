import { spokeChainConfig } from "@sodax/types";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { runWithRequestContext } from "../requestContext.js";
// The SDK's own builds, recorded live: unsigned, as a wallet gets them.
import builds from "../shared/__fixtures__/non-evm-builds.json" with { type: "json" };
import { MemoryRecordBackend } from "../shared/recordStore.js";
import { SIGN_WINDOW_MS } from "../shared/recordStore.js";
import { toChain } from "../shared/resolver.js";
import { HUB_RELAY_ID, decodeSendMessage } from "../shared/sourceTx.js";
import { pinnedSourceOf } from "../shared/sources/index.js";
import type { EvmStep, NonEvmStep } from "../shared/sources/types.js";
import {
  approveCalldata,
  blockNumber,
  buildDeposit,
  buildMessage,
  buildMmDeposit,
  initSodax,
  isHubWallet,
  mmInPayload,
  mmOutPayload,
  recipientReady,
  routesCalls,
  simulateHubTxs,
  simulateMmDeposit,
  simulateMmMessage,
  tokenAllowance,
  userHubWallet,
  walletBalance,
} from "../sodax.js";
import golden from "./__fixtures__/mm-payloads.json" with { type: "json" };
import {
  ARBITRUM,
  ARB_ETH,
  ARB_USDC,
  BASE,
  BASE_USDC,
  ETH_RESERVE,
  SOLANA,
  USDC_RESERVE,
  USDC_VAULT,
  packagedToken,
  reserve,
  row,
  summary,
  units,
} from "./__fixtures__/reads.js";
import { positionOf } from "./position.js";
import { prepareBorrow, prepareRepay, prepareSupply, prepareWithdraw } from "./prepare.js";
import { MM_KEEP_MS, mmRecords } from "./records.js";
import { payoutRoom, reserveFor, supplyRoom } from "./reserves.js";
import type { MmQuote, MmUserSummary } from "./types.js";

// The SDK builds every call list, deposit and message for real; only what reads a chain is stubbed.
vi.mock("../sodax.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../sodax.js")>();
  return {
    ...actual,
    blockNumber: vi.fn(),
    buildMessage: vi.fn(actual.buildMessage),
    buildMmDeposit: vi.fn(actual.buildMmDeposit),
    buildDeposit: vi.fn(),
    isHubWallet: vi.fn(),
    mmInPayload: vi.fn(actual.mmInPayload),
    mmOutPayload: vi.fn(actual.mmOutPayload),
    recipientReady: vi.fn(),
    simulateHubTxs: vi.fn(),
    simulateMmDeposit: vi.fn(),
    simulateMmMessage: vi.fn(),
    tokenAllowance: vi.fn(),
    userHubWallet: vi.fn(),
    walletBalance: vi.fn(),
  };
});
vi.mock("./reserves.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./reserves.js")>()),
  reserveFor: vi.fn(),
  supplyRoom: vi.fn(),
  payoutRoom: vi.fn(),
}));
vi.mock("./position.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./position.js")>()),
  positionOf: vi.fn(),
}));

const NOW = Date.parse("2026-12-01T12:00:00Z");
const ADDRESS = `0x${"1".repeat(40)}`;
const OTHER = `0x${"2".repeat(40)}`;
// The golden call lists were built for this hub wallet.
const HUB_WALLET = golden.hubWallet;
const ASSET_MANAGER = spokeChainConfig[ARBITRUM].addresses.assetManager;
const CONNECTION = spokeChainConfig[ARBITRUM].addresses.connection;
const ARB_BNUSD = packagedToken(ARBITRUM, "bnUSD");
const BNUSD_RESERVE = reserve({ vault: ARB_BNUSD.vault, symbol: "sodabnUSD" });

const usdc = (tokens: number) => units(tokens, 6);
const asKey = <T>(run: () => T) => runWithRequestContext({ apiKey: "sodax_a" }, run);
const lower = (text: string) => text.toLowerCase();
const evm = (quote: MmQuote) => quote.steps as EvmStep[];

/** The position the fixtures give: 1,000 USDC of collateral at 80%, 400 USDC of debt, a health factor of 2. */
const holds = (position: MmUserSummary = summary({ hubWallet: HUB_WALLET })) =>
  vi.mocked(positionOf).mockResolvedValue({ chain: toChain(ARBITRUM), address: ADDRESS, summary: position });

const supply = (over: Partial<Parameters<typeof prepareSupply>[0]> = {}) =>
  asKey(() => prepareSupply({ chain: "arbitrum", token: "USDC", amount: "1", address: ADDRESS, ...over }));
const repay = (amount: string) =>
  asKey(() => prepareRepay({ chain: "arbitrum", token: "USDC", amount, address: ADDRESS }));
const withdraw = (over: Partial<Parameters<typeof prepareWithdraw>[0]> = {}) =>
  asKey(() => prepareWithdraw({ chain: "arbitrum", token: "USDC", amount: "100", address: ADDRESS, ...over }));
const borrow = (over: Partial<Parameters<typeof prepareBorrow>[0]> = {}) =>
  asKey(() => prepareBorrow({ chain: "arbitrum", token: "USDC", amount: "100", address: ADDRESS, ...over }));

const kept = async (quote: MmQuote) => {
  const record = await asKey(() => mmRecords.get(quote.actionId));
  if (!record || record === "key_mismatch") throw new Error("no record");
  return record;
};

beforeAll(() => initSodax());

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mmRecords.use(new MemoryRecordBackend());
  vi.mocked(blockNumber).mockReset().mockResolvedValue(1n);
  vi.mocked(buildMessage).mockClear();
  vi.mocked(buildMmDeposit).mockClear();
  vi.mocked(buildDeposit).mockReset();
  vi.mocked(isHubWallet).mockReset().mockResolvedValue(false);
  vi.mocked(mmInPayload).mockClear();
  vi.mocked(mmOutPayload).mockClear();
  vi.mocked(recipientReady).mockReset().mockResolvedValue(true);
  vi.mocked(simulateHubTxs).mockReset().mockResolvedValue(true);
  vi.mocked(simulateMmDeposit).mockReset().mockResolvedValue(true);
  vi.mocked(simulateMmMessage).mockReset().mockResolvedValue(true);
  vi.mocked(tokenAllowance).mockReset().mockResolvedValue(0n);
  vi.mocked(userHubWallet).mockReset().mockResolvedValue(HUB_WALLET);
  vi.mocked(walletBalance).mockReset().mockResolvedValue(usdc(10_000));
  vi.mocked(reserveFor).mockReset().mockResolvedValue(USDC_RESERVE);
  vi.mocked(supplyRoom).mockReset().mockResolvedValue({ supported: true, room: null });
  vi.mocked(payoutRoom)
    .mockReset()
    .mockResolvedValue({ held: usdc(5000), rateLimit: null, available: usdc(5000) });
  vi.mocked(positionOf).mockReset();
  holds();
  return () => vi.useRealTimers();
});

describe("a supply", () => {
  it("is an approve of exactly the amount to the asset manager, then the deposit carrying the SDK's call list", async () => {
    const quote = await supply();
    const payload = golden.cases.find(({ name }) => name === "supply")?.payload as string;
    expect(quote).toMatchObject({
      status: "ready",
      action: "supply",
      expiresAt: new Date(NOW + SIGN_WINDOW_MS).toISOString(),
      expiresInSec: SIGN_WINDOW_MS / 1000,
      chain: { key: ARBITRUM, name: "Arbitrum" },
      address: ADDRESS,
      hubWallet: HUB_WALLET,
      reserve: { vault: USDC_RESERVE.vault, symbol: "sodaUSDC" },
      send: { chain: { key: ARBITRUM }, symbol: "USDC", address: ARB_USDC.address, amount: "1" },
      batch: { replaces: ["approve", "supply"], method: "wallet_sendCalls" },
    });
    expect(quote.receive ?? quote.healthFactor ?? quote.lowHealthFactor ?? quote.max).toBeUndefined();
    const [approve, deposit] = evm(quote);
    expect(quote.steps).toHaveLength(2);
    expect(approve).toMatchObject({
      kind: "approve",
      chainId: 42161,
      tx: { from: ADDRESS, to: ARB_USDC.address, value: "0x0", chainId: "0xa4b1" },
      approves: { token: ARB_USDC.address, symbol: "USDC", spender: ASSET_MANAGER, amount: "1" },
    });
    expect(approve.tx.data).toBe(approveCalldata(ARB_USDC.address, ASSET_MANAGER, usdc(1)));
    expect(deposit).toMatchObject({ kind: "supply", chainId: 42161, tx: { from: ADDRESS, value: "0x0" } });
    expect(lower(deposit.tx.to)).toBe(lower(ASSET_MANAGER));
    expect(lower(deposit.tx.data)).toContain(lower(payload.slice(2)));
    // The simulation ran on exactly what the step carries.
    expect(simulateMmDeposit).toHaveBeenCalledWith({
      srcChainKey: ARBITRUM,
      srcAddress: ADDRESS,
      token: ARB_USDC.address,
      amount: usdc(1),
      hubWallet: HUB_WALLET,
      payload,
    });
    expect(tokenAllowance).toHaveBeenCalledWith(ARBITRUM, ARB_USDC.address, ADDRESS, ASSET_MANAGER);
    // The hub runs a spoke's deposit only through the relay: no transaction of the hub's own to run or record.
    expect(simulateHubTxs).not.toHaveBeenCalled();
    expect(await kept(quote)).not.toHaveProperty("hubCalldata");
  });

  it("is the deposit alone when the allowance covers the amount", async () => {
    vi.mocked(tokenAllowance).mockResolvedValue(usdc(1));
    const quote = await supply();
    expect(evm(quote).map(({ kind }) => kind)).toEqual(["supply"]);
    expect(quote.batch).toBeUndefined();
  });

  it("resets an allowance that is short but not zero before the approve, and keeps the reset out of the batch", async () => {
    vi.mocked(tokenAllowance).mockResolvedValue(usdc(1) / 2n);
    const quote = await supply();
    const steps = evm(quote);
    expect(steps.map(({ kind }) => kind)).toEqual(["reset_approve", "approve", "supply"]);
    expect(steps[0].approves).toMatchObject({ spender: ASSET_MANAGER, amount: "0" });
    expect(steps[1].approves).toMatchObject({ spender: ASSET_MANAGER, amount: "1" });
    expect(quote.batch?.replaces).toEqual(["approve", "supply"]);
  });

  it("keeps the record its track call takes, with the call list for the relay", async () => {
    const quote = await supply({ amount: "1.5" });
    const record = await kept(quote);
    expect(record).toMatchObject({
      action: "supply",
      srcChainKey: ARBITRUM,
      srcAddress: ADDRESS,
      hubWallet: HUB_WALLET,
      token: ARB_USDC.address,
      poolAmount: "1500000000000000000",
      expiresAt: NOW + MM_KEEP_MS,
    });
    expect(record.relayData.address).toBe(HUB_WALLET);
    expect(lower(evm(quote)[1].tx.data)).toContain(lower(record.relayData.payload.slice(2)));
    expect(record.dstChainKey).toBeUndefined();
  });

  it("sends the native coin as the deposit's value, with nothing to approve", async () => {
    vi.mocked(reserveFor).mockResolvedValue(ETH_RESERVE);
    vi.mocked(walletBalance).mockResolvedValue(units(2));
    const quote = await supply({ token: "native", amount: "0.5" });
    expect(tokenAllowance).not.toHaveBeenCalled();
    expect(quote.steps).toHaveLength(1);
    expect(evm(quote)[0]).toMatchObject({ kind: "supply", tx: { value: `0x${(units(1) / 2n).toString(16)}` } });
    expect(quote.send).toMatchObject({ symbol: "ETH", address: ARB_ETH.address, amount: "0.5" });
  });

  it('reports a simulation "no" as the hub refusing it, with no guessed reason, and logs it', async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    vi.mocked(simulateMmDeposit).mockResolvedValue(false);
    await expect(supply()).rejects.toMatchObject({
      code: "MONEY_MARKET_REJECTED",
      details: { reason: "hub_refused" },
      retryable: false,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(buildMmDeposit).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("is CHAIN_UNAVAILABLE when the simulation or the allowance can't be read", async () => {
    vi.mocked(simulateMmDeposit).mockRejectedValueOnce(new Error("simulation not run"));
    await expect(supply()).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE", retryable: true });
    vi.mocked(tokenAllowance).mockRejectedValueOnce(new Error("rpc down"));
    await expect(supply()).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE" });
  });

  it.each([
    ["to another contract", { to: OTHER, value: 0n }],
    ["carrying value for a token", { to: ASSET_MANAGER, value: 1n }],
  ])("refuses a deposit built %s as this server's fault", async (_, built) => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    vi.mocked(buildMmDeposit).mockResolvedValueOnce({ data: "0x", ...built });
    await expect(supply()).rejects.toMatchObject({ code: "INTERNAL", retryable: false });
    error.mockRestore();
  });

  it("refuses before any read: a chain nothing starts from, a pasted key, an amount that isn't one", async () => {
    await expect(supply({ chain: "bitcoin", token: "BTC" })).rejects.toMatchObject({ code: "UNSUPPORTED_SOURCE" });
    await expect(supply({ address: `0x${"a".repeat(64)}` })).rejects.toMatchObject({ code: "SECRET_REJECTED" });
    await expect(supply({ address: "0x1234" })).rejects.toMatchObject({
      code: "INVALID_ADDRESS",
      details: { field: "address" },
    });
    await expect(supply({ token: "NOPE" })).rejects.toMatchObject({
      code: "UNKNOWN_TOKEN",
      details: { field: "token" },
    });
    await expect(supply({ token: "native", amount: "max" })).rejects.toMatchObject({
      code: "INVALID_AMOUNT",
      details: { field: "amount" },
    });
    expect(walletBalance).not.toHaveBeenCalled();
    await expect(supply({ amount: "0.0000001" })).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
    expect(reserveFor).not.toHaveBeenCalled();
    expect(userHubWallet).not.toHaveBeenCalled();
  });

  it("refuses with the bound that offers least, so the amount offered passes every guard", async () => {
    const ten = { amount: "10" };
    vi.mocked(walletBalance).mockResolvedValue(usdc(3));
    vi.mocked(supplyRoom).mockResolvedValue({ supported: true, room: usdc(5) });
    await expect(supply(ten)).rejects.toMatchObject({ details: { reason: "balance", maxAmount: "3" } });
    vi.mocked(walletBalance).mockResolvedValue(usdc(7));
    await expect(supply(ten)).rejects.toMatchObject({ details: { reason: "vault_room", maxAmount: "5" } });
    // Nothing held passes no bound: that refusal stands, whatever the vault takes.
    vi.mocked(walletBalance).mockResolvedValue(0n);
    await expect(supply(ten)).rejects.toMatchObject({ details: { reason: "balance", maxAmount: "0" } });
    vi.mocked(reserveFor).mockResolvedValue(reserve({ frozen: true }));
    await expect(supply()).rejects.toMatchObject({ code: "RESTRICTED_TOKEN", details: { reason: "frozen" } });
    expect(simulateMmDeposit).not.toHaveBeenCalled();
  });

  it('takes "max" as the wallet\'s whole balance as read, weighed by every guard', async () => {
    const HALF_25 = usdc(25) / 2n;
    vi.mocked(walletBalance).mockResolvedValue(HALF_25);
    const quote = await supply({ amount: " MAX " });
    expect(quote).toMatchObject({ max: true, send: { amount: "12.5" } });
    expect(simulateMmDeposit).toHaveBeenCalledWith(expect.objectContaining({ amount: HALF_25 }));
    // One read: the balance is the amount.
    expect(walletBalance).toHaveBeenCalledTimes(1);
    vi.mocked(supplyRoom).mockResolvedValue({ supported: true, room: usdc(5) });
    await expect(supply({ amount: "max" })).rejects.toMatchObject({
      details: { reason: "vault_room", maxAmount: "5" },
    });
    vi.mocked(walletBalance).mockResolvedValue(0n);
    await expect(supply({ amount: "max" })).rejects.toMatchObject({
      message: "The wallet holds no USDC on Arbitrum.",
      details: { reason: "balance" },
    });
  });

  it("builds a supply of bnUSD into its vault's reserve", async () => {
    vi.mocked(reserveFor).mockResolvedValue(BNUSD_RESERVE);
    vi.mocked(walletBalance).mockResolvedValue(units(10));
    const quote = await supply({ token: "bnUSD" });
    expect(quote).toMatchObject({ action: "supply", send: { symbol: "bnUSD", amount: "1" } });
    expect(mmInPayload).toHaveBeenCalledWith("supply", expect.objectContaining({ token: ARB_BNUSD.address }));
  });
});

describe("a repay", () => {
  it("is the supply's steps with the repay's call list, and the health factor it leaves", async () => {
    const quote = await repay("2.5");
    const payload = golden.cases.find(({ name }) => name === "repay")?.payload as string;
    expect(quote).toMatchObject({
      action: "repay",
      send: { symbol: "USDC", amount: "2.5" },
      healthFactor: { before: 2 },
      batch: { replaces: ["approve", "repay"] },
    });
    expect(quote.healthFactor?.after).toBeCloseTo(800 / 397.5, 9);
    expect(quote.lowHealthFactor ?? quote.max).toBeUndefined();
    expect(evm(quote).map(({ kind }) => kind)).toEqual(["approve", "repay"]);
    expect(lower(evm(quote)[1].tx.to)).toBe(lower(ASSET_MANAGER));
    expect(await kept(quote)).toMatchObject({ poolReserve: USDC_VAULT, relayData: { address: HUB_WALLET, payload } });
    expect(userHubWallet).not.toHaveBeenCalled();
  });

  it('takes "max" as the debt as read, rounded down to the chain token: never more than is owed', async () => {
    // 400.0000009 USDC of debt in the vault's 18 decimals; USDC on Arbitrum counts 6.
    holds(
      summary({ hubWallet: HUB_WALLET, rows: [row({ borrowed: units(400) + 900_000_000_000n, borrowedUsd: 400 })] }),
    );
    const quote = await repay("max");
    expect(quote).toMatchObject({ max: true, send: { amount: "400" }, healthFactor: { before: 2, after: null } });
    expect(simulateMmDeposit).toHaveBeenCalledWith(expect.objectContaining({ amount: usdc(400) }));
  });

  it("refuses more than the debt, naming it", async () => {
    await expect(repay("400.000001")).rejects.toMatchObject({
      code: "AMOUNT_TOO_LARGE",
      details: { reason: "over_debt", maxAmount: "400" },
    });
    await expect(repay("400")).resolves.toMatchObject({ send: { amount: "400" } });
  });

  it.each(["max", "1"])('refuses "%s" where nothing is owed', async amount => {
    holds(summary({ hubWallet: HUB_WALLET, healthFactor: null, debtUsd: 0, rows: [row()] }));
    await expect(repay(amount)).rejects.toMatchObject({ code: "AMOUNT_TOO_LARGE", details: { reason: "no_debt" } });
    expect(simulateMmDeposit).not.toHaveBeenCalled();
  });

  it("says nothing is owed before what the vault takes: no repay fits either way", async () => {
    holds(summary({ hubWallet: HUB_WALLET, healthFactor: null, debtUsd: 0, rows: [row()] }));
    vi.mocked(supplyRoom).mockResolvedValue({ supported: false, room: 0n });
    await expect(repay("1")).rejects.toMatchObject({ details: { reason: "no_debt" } });
  });

  it("needs room in the vault as a supply does: a repay is a deposit", async () => {
    vi.mocked(supplyRoom).mockResolvedValue({ supported: false, room: 0n });
    await expect(repay("1")).rejects.toMatchObject({ details: { reason: "vault_unsupported" } });
  });

  it.each(["MAX", " Max "])('takes "%s" as "max"', async amount => {
    await expect(repay(amount)).resolves.toMatchObject({ max: true, send: { amount: "400" } });
  });

  it("leaves the health factor out where the pool gives no price, and still prepares", async () => {
    vi.mocked(reserveFor).mockResolvedValue(reserve({ priceUsd: null }));
    const quote = await repay("100");
    expect(quote).toMatchObject({ status: "ready", send: { amount: "100" } });
    expect(quote).not.toHaveProperty("healthFactor");
  });

  it('repays a bnUSD debt, "max" as read', async () => {
    vi.mocked(reserveFor).mockResolvedValue(BNUSD_RESERVE);
    vi.mocked(walletBalance).mockResolvedValue(units(100));
    holds(summary({ rows: [row(), row({ vault: ARB_BNUSD.vault, supplied: 0n, borrowed: units(50) })] }));
    const quote = await asKey(() =>
      prepareRepay({ chain: "arbitrum", token: "bnUSD", amount: "max", address: ADDRESS }),
    );
    expect(quote).toMatchObject({ action: "repay", max: true, send: { symbol: "bnUSD", amount: "50" } });
  });
});

describe("a supply or a repay for another position", () => {
  const TARGET = `0x${"3".repeat(40)}`;
  // The sender's hub wallet on Arbitrum runs the calls; any other chain or address has its own.
  const wallets = () =>
    vi
      .mocked(userHubWallet)
      .mockImplementation(async (chainKey, address) =>
        chainKey === ARBITRUM && address === ADDRESS ? HUB_WALLET : TARGET,
      );

  it("refuses the signer's own hub wallet as toAddress, for a position or a payout: no key signs for it", async () => {
    wallets();
    const refused = { code: "INVALID_ADDRESS", details: { field: "toAddress" } };
    await expect(supply({ toChain: "base", toAddress: HUB_WALLET })).rejects.toMatchObject(refused);
    await expect(withdraw({ toChain: "base", toAddress: HUB_WALLET })).rejects.toMatchObject(refused);
    await expect(borrow({ toChain: "sonic", toAddress: HUB_WALLET })).rejects.toMatchObject(refused);
    expect(simulateMmDeposit).not.toHaveBeenCalled();
    expect(simulateMmMessage).not.toHaveBeenCalled();
  });

  it("refuses the signer's hub wallet of another chain too: a read without a chain shows each one", async () => {
    const BASE_WALLET = `0x${"b".repeat(40)}`;
    vi.mocked(userHubWallet).mockImplementation(async (chainKey, address) =>
      address !== ADDRESS ? TARGET : chainKey === "0x2105.base" ? BASE_WALLET : HUB_WALLET,
    );
    const refused = { code: "INVALID_ADDRESS", details: { field: "toAddress" } };
    await expect(supply({ toChain: "sonic", toAddress: BASE_WALLET })).rejects.toMatchObject(refused);
    await expect(withdraw({ toChain: "sonic", toAddress: BASE_WALLET })).rejects.toMatchObject(refused);
    // Another address entirely is still taken.
    await expect(supply({ toChain: "sonic", toAddress: TARGET })).resolves.toMatchObject({ status: "ready" });
  });

  it("refuses anyone's hub wallet as toAddress, as its code on the hub tells one", async () => {
    wallets();
    const ANOTHERS = `0x${"c".repeat(40)}`;
    vi.mocked(isHubWallet).mockImplementation(async address => address === ANOTHERS);
    const refused = {
      code: "INVALID_ADDRESS",
      message: "That is a SODAX account (hub wallet), not a wallet.",
      details: { field: "toAddress" },
    };
    await expect(supply({ toChain: "base", toAddress: ANOTHERS })).rejects.toMatchObject(refused);
    await expect(withdraw({ toChain: "base", toAddress: ANOTHERS })).rejects.toMatchObject(refused);
    await expect(borrow({ toChain: "sonic", toAddress: ANOTHERS })).rejects.toMatchObject(refused);
    expect(isHubWallet).toHaveBeenCalledWith(ANOTHERS);
    expect(simulateMmDeposit).not.toHaveBeenCalled();
    expect(simulateMmMessage).not.toHaveBeenCalled();
    // A failed read of it is the hub's, never a wallet.
    vi.mocked(isHubWallet).mockRejectedValue(new Error("SDK call failed"));
    await expect(supply({ toChain: "base", toAddress: ANOTHERS })).rejects.toMatchObject({
      code: "CHAIN_UNAVAILABLE",
      details: { chainKey: "sonic" },
    });
  });

  it("names toChain, not chain, when the position's chain isn't one", async () => {
    wallets();
    await expect(supply({ toChain: "arbitrm" })).rejects.toMatchObject({ details: { field: "toChain" } });
    const typo = asKey(() =>
      prepareRepay({ chain: "arbitrum", token: "USDC", amount: "1", address: ADDRESS, toChain: "arbitrm" }),
    );
    await expect(typo).rejects.toMatchObject({ details: { field: "toChain" } });
  });

  it("supplies into the same address's position on Base: deposited to the sender's hub wallet, on behalf of Base's", async () => {
    wallets();
    const quote = await supply({ toChain: "base" });
    expect(quote).toMatchObject({
      hubWallet: HUB_WALLET,
      position: { chain: { key: BASE }, address: ADDRESS, hubWallet: TARGET },
      send: { chain: { key: ARBITRUM }, amount: "1" },
    });
    expect(userHubWallet).toHaveBeenCalledWith(BASE, ADDRESS);
    expect(mmInPayload).toHaveBeenCalledWith("supply", {
      srcChainKey: ARBITRUM,
      token: ARB_USDC.address,
      amount: usdc(1),
      hubWallet: TARGET,
    });
    const record = await kept(quote);
    expect(record).toMatchObject({
      hubWallet: HUB_WALLET,
      position: { chainKey: BASE, address: ADDRESS, hubWallet: TARGET },
      relayData: { address: HUB_WALLET },
    });
    // The pool's supply is on behalf of Base's hub wallet, the only wallet the call list names.
    const { payload } = record.relayData;
    expect(lower(payload)).toContain(lower(TARGET.slice(2)));
    expect(lower(payload)).not.toContain(lower(HUB_WALLET.slice(2)));
    // The deposit goes to the sender's hub wallet, which runs that list, and was simulated as such.
    const deposit = evm(quote)[1];
    expect(lower(deposit.tx.data)).toContain(lower(HUB_WALLET.slice(2)));
    expect(lower(deposit.tx.data)).toContain(lower(payload.slice(2)));
    expect(simulateMmDeposit).toHaveBeenCalledWith(expect.objectContaining({ hubWallet: HUB_WALLET, payload }));
  });

  it("repays another position's debt: \"max\" and the health factor are that position's", async () => {
    wallets();
    holds(summary({ hubWallet: TARGET, rows: [row({ supplied: units(1000), borrowed: units(50), borrowedUsd: 50 })] }));
    const quote = await asKey(() =>
      prepareRepay({ chain: "arbitrum", token: "USDC", amount: "max", address: ADDRESS, toChain: "base" }),
    );
    expect(positionOf).toHaveBeenCalledExactlyOnceWith(BASE, ADDRESS);
    expect(quote).toMatchObject({
      max: true,
      send: { amount: "50" },
      hubWallet: HUB_WALLET,
      position: { chain: { key: BASE }, hubWallet: TARGET },
      healthFactor: { before: 2 },
    });
    expect(mmInPayload).toHaveBeenCalledWith("repay", expect.objectContaining({ hubWallet: TARGET, amount: usdc(50) }));
    expect(simulateMmDeposit).toHaveBeenCalledWith(expect.objectContaining({ hubWallet: HUB_WALLET }));
  });

  it("supplies into another address's position on the same chain", async () => {
    wallets();
    const quote = await supply({ toAddress: OTHER });
    expect(quote.position).toMatchObject({ chain: { key: ARBITRUM }, address: OTHER, hubWallet: TARGET });
    expect(userHubWallet).toHaveBeenCalledWith(ARBITRUM, OTHER);
  });

  it("is the sender's own position when toChain and toAddress name it", async () => {
    const quote = await supply({ toChain: "arbitrum", toAddress: ADDRESS });
    expect(quote.position).toBeUndefined();
    expect((await kept(quote)).position).toBeUndefined();
    expect(userHubWallet).toHaveBeenCalledOnce();
  });

  it("needs toAddress across address families, and refuses an owner that burns or can't sign there", async () => {
    await expect(supply({ toChain: "solana" })).rejects.toMatchObject({
      code: "INVALID_ADDRESS",
      details: { field: "toAddress" },
    });
    await expect(
      supply({ toChain: "base", toAddress: "0x000000000000000000000000000000000000dEaD" }),
    ).rejects.toMatchObject({
      code: "INVALID_ADDRESS",
      message: "That address burns whatever it receives on Base.",
      details: { field: "toAddress" },
    });
    await expect(supply({ toChain: "near", toAddress: OTHER })).rejects.toMatchObject({
      code: "INVALID_ADDRESS",
      message: "Money market actions from an Ethereum-style (0x) NEAR account aren't supported here.",
      details: { field: "toAddress" },
    });
    expect(simulateMmDeposit).not.toHaveBeenCalled();
  });

  it("refuses a NEAR name nobody holds yet as the owner: whoever registers it would own the position", async () => {
    // Neither the unregistered name nor the unfunded implicit account exists on NEAR yet.
    const IMPLICIT = "ab".repeat(32);
    vi.mocked(walletBalance).mockImplementation(async (chainKey, address) =>
      chainKey === "near" && (address === "nobody.near" || address === IMPLICIT) ? null : usdc(10_000),
    );
    await expect(supply({ toChain: "near", toAddress: "nobody.near" })).rejects.toMatchObject({
      code: "INVALID_ADDRESS",
      details: { field: "toAddress" },
    });
    expect(simulateMmDeposit).not.toHaveBeenCalled();
    // An account that exists, and an implicit one, which is its key's from the start, are taken.
    await expect(supply({ toChain: "near", toAddress: "alice.near" })).resolves.toMatchObject({ status: "ready" });
    await expect(supply({ toChain: "near", toAddress: IMPLICIT })).resolves.toMatchObject({ status: "ready" });
  });

  it("refuses a position on a chain no withdraw starts from here, naming those that do", async () => {
    const refused = await supply({ toChain: "bitcoin" }).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: "UNSUPPORTED_CHAIN", details: { field: "toChain" } });
    const offered = (refused as { details: { positionChains: { key: string }[] } }).details.positionChains;
    expect(offered.map(({ key }) => key)).toEqual(expect.arrayContaining([ARBITRUM, BASE, SOLANA, "sonic"]));
    expect(offered.map(({ key }) => key)).not.toContain("bitcoin");
    expect(userHubWallet).not.toHaveBeenCalled();
  });
});

describe("a withdraw", () => {
  it("is one message from the wallet to its hub wallet, paid out on the same chain to the wallet", async () => {
    const quote = await withdraw();
    const payload = mmOutPayload("withdraw", {
      hubWallet: HUB_WALLET,
      dstChainKey: ARBITRUM,
      dstAddress: ADDRESS,
      token: ARB_USDC.address,
      amount: usdc(100),
    }) as string;
    expect(quote).toMatchObject({
      action: "withdraw",
      chain: { key: ARBITRUM },
      hubWallet: HUB_WALLET,
      receive: { chain: { key: ARBITRUM }, symbol: "USDC", address: ARB_USDC.address, amount: "100" },
      toAddress: ADDRESS,
      healthFactor: { before: 2 },
    });
    expect(quote.healthFactor?.after).toBeCloseTo(1.8, 9);
    expect(quote.send ?? quote.batch ?? quote.lowHealthFactor ?? quote.max).toBeUndefined();
    expect(quote.steps).toHaveLength(1);
    const [step] = evm(quote);
    expect(step).toMatchObject({ kind: "withdraw", chainId: 42161, tx: { from: ADDRESS, value: "0x0" } });
    expect(lower(step.tx.to)).toBe(lower(CONNECTION));
    const message = decodeSendMessage(step.tx.data);
    expect(message?.dstChainId).toBe(HUB_RELAY_ID);
    expect(lower(message?.dstAddress ?? "")).toBe(lower(HUB_WALLET));
    expect(lower(message?.payload ?? "")).toBe(lower(payload));
    expect(simulateMmMessage).toHaveBeenCalledWith({
      srcChainKey: ARBITRUM,
      srcAddress: ADDRESS,
      hubWallet: HUB_WALLET,
      payload,
    });
    const record = await kept(quote);
    expect(record).toMatchObject({
      action: "withdraw",
      relayData: { address: HUB_WALLET, payload },
      dstChainKey: ARBITRUM,
    });
    expect(record).not.toHaveProperty("hubCalldata");
    expect(simulateHubTxs).not.toHaveBeenCalled();
    expect(walletBalance).not.toHaveBeenCalled();
  });

  it("pays out on another chain, in that chain's token, to another address", async () => {
    const quote = await withdraw({ toChain: "base", toAddress: OTHER });
    expect(quote).toMatchObject({
      chain: { key: ARBITRUM },
      receive: { chain: { key: BASE }, address: BASE_USDC.address, amount: "100" },
      toAddress: OTHER,
    });
    expect(payoutRoom).toHaveBeenCalledWith(BASE, BASE_USDC.address);
    expect(reserveFor).toHaveBeenCalledWith(BASE, BASE_USDC.address);
    // Signed where the position is, whatever the payout chain.
    expect(lower(evm(quote)[0].tx.to)).toBe(lower(CONNECTION));
    const payload = mmOutPayload("withdraw", {
      hubWallet: HUB_WALLET,
      dstChainKey: BASE,
      dstAddress: OTHER,
      token: BASE_USDC.address,
      amount: usdc(100),
    });
    expect(await kept(quote)).toMatchObject({
      srcChainKey: ARBITRUM,
      token: BASE_USDC.address,
      dstChainKey: BASE,
      poolReserve: USDC_VAULT,
      poolAmount: "100000000000000000000",
      relayData: { payload },
    });
  });

  it('takes "max" as everything supplied as read, rounded down to the chain token', async () => {
    holds(
      summary({ hubWallet: HUB_WALLET, healthFactor: null, debtUsd: 0, rows: [row({ supplied: units(1000) + 7n })] }),
    );
    const quote = await withdraw({ amount: "max" });
    expect(quote).toMatchObject({
      max: true,
      receive: { amount: "1000" },
      healthFactor: { before: null, after: null },
    });
    expect(quote.lowHealthFactor).toBeUndefined();
  });

  it("refuses more than is supplied, and anything where nothing is", async () => {
    holds(summary({ hubWallet: HUB_WALLET, healthFactor: null, debtUsd: 0, rows: [row()] }));
    await expect(withdraw({ amount: "1000.000001" })).rejects.toMatchObject({
      details: { reason: "over_supplied", maxAmount: "1000" },
    });
    holds(summary({ hubWallet: HUB_WALLET, healthFactor: null, debtUsd: 0, rows: [] }));
    await expect(withdraw({ amount: "max" })).rejects.toMatchObject({ details: { reason: "nothing_supplied" } });
  });

  // 800 of weighted collateral over 400 of debt: 245 out leaves 1.51, 255 leaves 1.49.
  it("warns under 1.5, and not at or above it, with the step to sign either way", async () => {
    const calm = await withdraw({ amount: "245" });
    expect(calm.healthFactor?.after).toBeCloseTo(1.51, 9);
    expect(calm.lowHealthFactor).toBeUndefined();
    const low = await withdraw({ amount: "255" });
    expect(low.healthFactor?.after).toBeCloseTo(1.49, 9);
    expect(low.lowHealthFactor).toBe(true);
    expect(low.healthFactor?.before).toBe(2);
    expect(low.steps).toHaveLength(1);
    expect((await kept(low)).action).toBe("withdraw");
  });

  // 200 of collateral at 80% over 400 of debt: 0.4, and the USDC withdrawn isn't part of it.
  it("lets out what isn't collateral from a position already under 1, with nothing asked", async () => {
    holds(
      summary({
        hubWallet: HUB_WALLET,
        healthFactor: 0.4,
        collateralUsd: 200,
        rows: [row({ usedAsCollateral: false, borrowed: units(400), borrowedUsd: 400 })],
      }),
    );
    const quote = await withdraw({ amount: "100" });
    expect(quote.healthFactor).toEqual({ before: 0.4, after: 0.4 });
    expect(quote.lowHealthFactor).toBeUndefined();
  });

  it("refuses one that leaves the health factor under 1, with the largest that passes", async () => {
    await expect(withdraw({ amount: "600" })).rejects.toMatchObject({
      code: "AMOUNT_TOO_LARGE",
      details: { reason: "health_factor", maxAmount: "500" },
    });
    expect(simulateMmMessage).not.toHaveBeenCalled();
  });

  it("offers what passes both the payout chain and the health factor, whichever is smaller", async () => {
    vi.mocked(payoutRoom).mockResolvedValue({ held: usdc(550), rateLimit: null, available: usdc(550) });
    await expect(withdraw({ amount: "600" })).rejects.toMatchObject({
      details: { reason: "health_factor", maxAmount: "500" },
    });
    vi.mocked(payoutRoom).mockResolvedValue({ held: usdc(450), rateLimit: null, available: usdc(450) });
    await expect(withdraw({ amount: "600" })).rejects.toMatchObject({
      details: { reason: "payout_held", maxAmount: "450" },
    });
  });

  it("refuses a payout the chain can't make, a recipient that burns it, and a chain it can't pay out to", async () => {
    vi.mocked(payoutRoom).mockResolvedValue({ held: usdc(50), rateLimit: null, available: usdc(50) });
    await expect(withdraw()).rejects.toMatchObject({ details: { reason: "payout_held", maxAmount: "50" } });
    await expect(withdraw({ toAddress: "0x000000000000000000000000000000000000dEaD" })).rejects.toMatchObject({
      code: "INVALID_ADDRESS",
      details: { field: "toAddress" },
    });
    await expect(withdraw({ toChain: "bitcoin", token: "BTC" })).rejects.toMatchObject({
      code: "UNSUPPORTED_CHAIN",
      details: { field: "toChain" },
    });
  });

  it('reports a simulation "no" as the hub refusing it, and a failed one as the chain\'s', async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    vi.mocked(simulateMmMessage).mockResolvedValueOnce(false);
    await expect(withdraw()).rejects.toMatchObject({
      code: "MONEY_MARKET_REJECTED",
      details: { reason: "hub_refused" },
    });
    vi.mocked(simulateMmMessage).mockRejectedValueOnce(new Error("simulation not run"));
    await expect(withdraw()).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE" });
    warn.mockRestore();
  });

  it('takes "MAX" as "max"', async () => {
    holds(summary({ hubWallet: HUB_WALLET, healthFactor: null, debtUsd: 0, rows: [row()] }));
    await expect(withdraw({ amount: "MAX" })).resolves.toMatchObject({ max: true, receive: { amount: "1000" } });
  });
});

describe("a borrow", () => {
  it('refuses "max", naming where the most it can be is read', async () => {
    await expect(borrow({ amount: " Max " })).rejects.toMatchObject({
      code: "INVALID_AMOUNT",
      message: expect.stringContaining("maxBorrow"),
      details: { field: "amount" },
    });
  });

  it("is one borrow message, with the health factor before and after", async () => {
    const quote = await borrow();
    const payload = mmOutPayload("borrow", {
      hubWallet: HUB_WALLET,
      dstChainKey: ARBITRUM,
      dstAddress: ADDRESS,
      token: ARB_USDC.address,
      amount: usdc(100),
    }) as string;
    expect(quote).toMatchObject({
      action: "borrow",
      receive: { symbol: "USDC", amount: "100" },
      toAddress: ADDRESS,
      healthFactor: { before: 2, after: 1.6 },
    });
    expect(quote.lowHealthFactor).toBeUndefined();
    const [step] = evm(quote);
    expect(step.kind).toBe("borrow");
    expect(lower(decodeSendMessage(step.tx.data)?.payload ?? "")).toBe(lower(payload));
    expect((await kept(quote)).relayData).toEqual({ address: HUB_WALLET, payload });
  });

  // 800 over 400 + 130 is 1.509; over 400 + 140 it is 1.481.
  it("warns under 1.5, with the step to sign", async () => {
    expect((await borrow({ amount: "130" })).lowHealthFactor).toBeUndefined();
    const low = await borrow({ amount: "140", toChain: "base" });
    expect(low).toMatchObject({ lowHealthFactor: true, healthFactor: { before: 2 } });
    expect(low.receive).toMatchObject({ chain: { key: BASE }, address: BASE_USDC.address });
    // Paid out on Base, owed by the position on Arbitrum, where it was signed.
    expect(low.debt).toEqual({ amount: "140", symbol: "USDC", chain: expect.objectContaining({ key: ARBITRUM }) });
    expect(low.steps).toHaveLength(1);
  });

  it('has no "max"', async () => {
    await expect(borrow({ amount: "max" })).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
  });

  it("bounds a borrow of bnUSD by its mint limit", async () => {
    vi.mocked(payoutRoom).mockResolvedValue({ held: units(5000), rateLimit: null, available: units(5000) });
    vi.mocked(reserveFor).mockResolvedValue({ ...BNUSD_RESERVE, availableLiquidity: units(40) });
    const refused = borrow({ token: "bnUSD" });
    await expect(refused).rejects.toMatchObject({ details: { reason: "liquidity", maxAmount: "40" } });
    await expect(refused).rejects.toThrow(/bnUSD's mint limit/);
    await expect(borrow({ token: "bnUSD", amount: "40" })).resolves.toMatchObject({
      receive: { symbol: "bnUSD", amount: "40" },
    });
  });

  it("takes the connection's partner fee from what is paid out", async () => {
    const fee = { address: `0x${"f".repeat(40)}`, bps: 100 };
    const quote = await asKey(() =>
      prepareBorrow({ chain: "arbitrum", token: "USDC", amount: "100", address: ADDRESS }, fee),
    );
    expect(quote).toMatchObject({
      receive: { amount: "99" },
      debt: { amount: "100", symbol: "USDC" },
      partnerFee: { amount: "1", address: fee.address },
    });
    expect(mmOutPayload).toHaveBeenCalledWith(
      "borrow",
      expect.objectContaining({ amount: usdc(100), partnerFee: fee }),
    );
    // The pool lends the whole amount; the fee comes out of the payout after.
    expect((await kept(quote)).poolAmount).toBe("100000000000000000000");
    expect((await borrow()).partnerFee).toBeUndefined();
    expect((await withdraw()).debt).toBeUndefined();
  });

  it("offers, over the payout room, the largest borrow whose payout after the partner fee fits", async () => {
    const fee = { address: `0x${"f".repeat(40)}`, bps: 100 };
    vi.mocked(payoutRoom).mockResolvedValue({ held: usdc(50), rateLimit: null, available: usdc(50) });
    const borrowWithFee = (amount: string) =>
      asKey(() => prepareBorrow({ chain: "arbitrum", token: "USDC", amount, address: ADDRESS }, fee));
    const refusal = await borrowWithFee("100").catch(error => error);
    expect(refusal.message).toContain("Only 50 USDC can be paid out");
    const { maxAmount } = refusal.details;
    expect(Number(maxAmount)).toBeGreaterThan(50);
    expect(refusal.recovery.choices[0].change.set.amount).toBe(maxAmount);
    // The offer pays out at most what fits; a unit more doesn't.
    await expect(borrowWithFee(maxAmount)).resolves.toMatchObject({ receive: { amount: "50" } });
    const over = (Number(maxAmount) + 0.000001).toFixed(6);
    await expect(borrowWithFee(over)).rejects.toMatchObject({ details: { reason: "payout_held" } });
  });

  it("refuses by the borrow guards: borrowing off, liquidity, the collateral's reach, the health factor", async () => {
    await expect(borrow({ amount: "351" })).rejects.toMatchObject({
      details: { reason: "borrow_power", maxAmount: "350" },
    });
    holds(summary({ hubWallet: HUB_WALLET, availableToBorrowUsd: 10_000 }));
    await expect(borrow({ amount: "500" })).rejects.toMatchObject({
      details: { reason: "health_factor", maxAmount: "400" },
    });
    vi.mocked(reserveFor).mockResolvedValue(reserve({ availableLiquidity: units(40) }));
    await expect(borrow()).rejects.toMatchObject({ details: { reason: "liquidity", maxAmount: "40" } });
    vi.mocked(reserveFor).mockResolvedValue(reserve({ borrowingEnabled: false }));
    await expect(borrow()).rejects.toMatchObject({ details: { reason: "borrowing_off" } });
    expect(simulateMmMessage).not.toHaveBeenCalled();
  });
});

/** Each non-EVM family's chain: a wallet there, and the SDK's raw builds as that family's wallet takes them. */
const SOLANA_USER = builds.solana.deposit.from;
const SUI_USER = builds.sui.deposit.from;
const NEAR_TX = {
  signerId: "alice.near",
  params: { contractId: "asset-manager.sodax.near", method: "transfer", args: {}, gas: 300n, deposit: 1n },
};
const NON_EVM = {
  SOLANA: { chainKey: SOLANA, address: SOLANA_USER, deposit: builds.solana.deposit, message: builds.solana.cancel },
  SUI: { chainKey: "sui", address: SUI_USER, deposit: builds.sui.deposit, message: builds.sui.cancel },
  STELLAR: {
    chainKey: "stellar",
    address: "GADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOZPI",
    deposit: { from: "G", to: "C", value: 1n, data: "AAAA" },
    message: { from: "G", to: "C", value: 0n, data: "AAAA" },
  },
  NEAR: { chainKey: "near", address: "alice.near", deposit: NEAR_TX, message: NEAR_TX },
  INJECTIVE: {
    chainKey: "injective-1",
    address: spokeChainConfig["injective-1"].addresses.assetManager,
    deposit: { from: "inj1", to: "inj1", signedDoc: { bodyBytes: new Uint8Array([1]), chainId: "injective-1" } },
    message: { from: "inj1", to: "inj1", signedDoc: { bodyBytes: new Uint8Array([2]), chainId: "injective-1" } },
  },
} as const;
type Family = keyof typeof NON_EVM;
const FAMILIES = Object.keys(NON_EVM) as Family[];
const usdcOn = (family: Family) => packagedToken(NON_EVM[family].chainKey, "USDC");
// One whole token, whatever the chain's decimals.
const one = (family: Family) => units(1, usdcOn(family).decimals);
const nonEvm = (quote: MmQuote) => quote.steps as NonEvmStep[];

describe("from a chain that isn't an EVM one", () => {
  beforeEach(() => {
    vi.mocked(walletBalance).mockResolvedValue(units(10_000, 24));
    // NEAR's probe reads its chain: a block height.
    const near = pinnedSourceOf("near")?.adapter;
    if (near?.probe) vi.spyOn(near, "probe").mockResolvedValue(1n);
    return () => vi.restoreAllMocks();
  });

  const from = (family: Family) => {
    const { chainKey, address } = NON_EVM[family];
    vi.mocked(positionOf).mockResolvedValue({
      chain: toChain(chainKey),
      address,
      summary: summary({ hubWallet: HUB_WALLET }),
    });
    return { chain: chainKey, token: "USDC", amount: "1", address };
  };

  it.each(FAMILIES)("%s: a supply is the SDK's deposit alone, checked by its family, with no approve", async family => {
    const { chainKey, address, deposit } = NON_EVM[family];
    vi.mocked(buildDeposit).mockResolvedValue(deposit);
    const quote = await asKey(() => prepareSupply(from(family)));
    const token = usdcOn(family);
    const payload = mmInPayload("supply", {
      srcChainKey: chainKey,
      token: token.address,
      amount: one(family),
      hubWallet: HUB_WALLET,
    }) as string;
    expect(quote).toMatchObject({ action: "supply", chain: { key: chainKey }, address, hubWallet: HUB_WALLET });
    expect(quote.send).toMatchObject({ chain: { key: chainKey }, address: token.address, amount: "1" });
    expect(quote.batch).toBeUndefined();
    expect(nonEvm(quote)).toEqual([{ kind: "supply", chainKey, chainType: family, tx: expect.any(Object) }]);
    const sent = { srcChainKey: chainKey, srcAddress: address, token: token.address, amount: one(family), payload };
    expect(buildDeposit).toHaveBeenCalledWith({ ...sent, to: HUB_WALLET });
    expect(simulateMmDeposit).toHaveBeenCalledWith({ ...sent, hubWallet: HUB_WALLET });
    expect(tokenAllowance).not.toHaveBeenCalled();
    expect(buildMmDeposit).not.toHaveBeenCalled();
    expect(walletBalance).toHaveBeenCalledWith(chainKey, address, expect.objectContaining({ address: token.address }));
    expect(await kept(quote)).toMatchObject({
      action: "supply",
      srcChainKey: chainKey,
      srcAddress: address,
      relayData: { address: HUB_WALLET, payload },
    });
  });

  it("a repay is the same deposit, as a repay step", async () => {
    holds(summary({ hubWallet: HUB_WALLET, rows: [row({ borrowed: units(400), borrowedUsd: 400 })] }));
    vi.mocked(buildDeposit).mockResolvedValue(NON_EVM.SOLANA.deposit);
    const quote = await asKey(() =>
      prepareRepay({ chain: SOLANA, token: "USDC", amount: "max", address: SOLANA_USER }),
    );
    expect(nonEvm(quote)).toEqual([{ kind: "repay", chainKey: SOLANA, chainType: "SOLANA", tx: expect.any(Object) }]);
    expect(quote).toMatchObject({ max: true, send: { amount: "400" } });
  });

  it("logs the relay data of a prepare from Solana, whose chain keeps only its hash, by the actionId", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    vi.mocked(buildDeposit).mockResolvedValue(NON_EVM.SOLANA.deposit);
    const quote = await asKey(() => prepareSupply(from("SOLANA")));
    const { relayData } = await kept(quote);
    expect(info).toHaveBeenCalledWith(
      {
        "chain.key": SOLANA,
        "action.id": quote.actionId,
        "relay.address": relayData.address,
        "relay.payload": relayData.payload,
      },
      expect.any(String),
    );
  });

  it("hands out a JSON step: a Sui-style sender set, bigints as strings, bytes as base64", async () => {
    vi.mocked(buildDeposit).mockResolvedValue(NON_EVM.INJECTIVE.deposit);
    const [injective] = nonEvm(await asKey(() => prepareSupply(from("INJECTIVE"))));
    expect(injective.tx).toMatchObject({ signedDoc: { bodyBytes: "AQ==" } });
    vi.mocked(buildDeposit).mockResolvedValue(NON_EVM.NEAR.deposit);
    const [near] = nonEvm(await asKey(() => prepareSupply(from("NEAR"))));
    expect(near.tx).toMatchObject({ signerId: "alice.near", params: { gas: "300", deposit: "1" } });
  });

  it("refuses a Solana deposit that calls another program than the packaged asset manager", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    // A message's build calls the connection alone.
    vi.mocked(buildDeposit).mockResolvedValue(NON_EVM.SOLANA.message);
    await expect(asKey(() => prepareSupply(from("SOLANA")))).rejects.toMatchObject({
      code: "INTERNAL",
      retryable: false,
    });
    error.mockRestore();
  });

  it("is CHAIN_UNAVAILABLE when the SDK can't build the deposit: the wallet may not exist yet", async () => {
    vi.mocked(buildDeposit).mockRejectedValue(new Error("deposit build failed"));
    await expect(asKey(() => prepareSupply(from("STELLAR")))).rejects.toMatchObject({
      code: "CHAIN_UNAVAILABLE",
      message: "Couldn't prepare the supply on Stellar right now.",
      details: { retryAfterSec: 60 },
    });
  });

  it("takes the Sui package the SDK reads from the chain, and refuses a deposit that calls anything else", async () => {
    vi.mocked(buildDeposit).mockResolvedValue(NON_EVM.SUI.deposit);
    holds(summary({ hubWallet: HUB_WALLET, rows: [row({ borrowed: units(400), borrowedUsd: 400 })] }));
    const repay = await asKey(() => prepareRepay(from("SUI")));
    expect(nonEvm(repay)).toEqual([{ kind: "repay", chainKey: "sui", chainType: "SUI", tx: expect.any(Object) }]);
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    // A message's build calls the connection alone.
    vi.mocked(buildDeposit).mockResolvedValue(NON_EVM.SUI.message);
    await expect(asKey(() => prepareSupply(from("SUI")))).rejects.toMatchObject({ code: "INTERNAL", retryable: false });
    error.mockRestore();
  });

  it.each(FAMILIES)("%s: a withdraw is one message step, paid out there to the wallet itself", async family => {
    const { chainKey, address, message } = NON_EVM[family];
    vi.mocked(buildMessage).mockResolvedValueOnce(message);
    const quote = await asKey(() => prepareWithdraw(from(family)));
    const token = usdcOn(family);
    const payload = mmOutPayload("withdraw", {
      hubWallet: HUB_WALLET,
      dstChainKey: chainKey,
      dstAddress: address,
      token: token.address,
      amount: one(family),
    }) as string;
    expect(payload).toBeDefined();
    expect(quote).toMatchObject({
      action: "withdraw",
      chain: { key: chainKey },
      receive: { chain: { key: chainKey }, address: token.address, amount: "1" },
      toAddress: address,
    });
    expect(nonEvm(quote)).toEqual([{ kind: "withdraw", chainKey, chainType: family, tx: expect.any(Object) }]);
    expect(buildMessage).toHaveBeenCalledWith({
      srcChainKey: chainKey,
      kind: "withdraw",
      sender: address,
      hubWallet: HUB_WALLET,
      payload,
    });
    expect(simulateMmMessage).toHaveBeenCalledWith({
      srcChainKey: chainKey,
      srcAddress: address,
      hubWallet: HUB_WALLET,
      payload,
    });
    // Only NEAR and Stellar have a recipient to ready: storage, an account and a trustline.
    const readied = family === "NEAR" || family === "STELLAR";
    expect(vi.mocked(recipientReady).mock.calls).toEqual(
      readied ? [[family, token.address, address, one(family)]] : [],
    );
    expect(await kept(quote)).toMatchObject({ srcChainKey: chainKey, dstChainKey: chainKey, relayData: { payload } });
    // A named NEAR account is read for being one; nothing else reads a balance.
    expect(vi.mocked(walletBalance).mock.calls).toEqual(
      family === "NEAR" ? [[chainKey, address, { address: "NEAR" }]] : [],
    );
  });

  it("refuses a NEAR payout to a name nobody holds yet, signed on NEAR or elsewhere", async () => {
    vi.mocked(walletBalance).mockImplementation(async (chainKey, address) =>
      chainKey === "near" && address === "nobody.near" ? null : units(10_000, 24),
    );
    const refused = { code: "INVALID_ADDRESS", details: { field: "toAddress" } };
    // Signed on NEAR, where a token with no storage there would otherwise be registered for the name first.
    vi.mocked(recipientReady).mockResolvedValue(false);
    await expect(asKey(() => prepareWithdraw({ ...from("NEAR"), toAddress: "nobody.near" }))).rejects.toMatchObject(
      refused,
    );
    // Ready by its storage, as native NEAR always is: the account check alone stands between the payout and the name.
    vi.mocked(recipientReady).mockResolvedValue(true);
    await expect(withdraw({ toChain: "near", toAddress: "nobody.near" })).rejects.toMatchObject(refused);
    expect(buildMessage).not.toHaveBeenCalled();
  });

  it("sets the sender on a Sui message, so no other account of the wallet signs it", async () => {
    vi.mocked(buildMessage).mockResolvedValueOnce(NON_EVM.SUI.message);
    const [step] = nonEvm(await asKey(() => prepareWithdraw(from("SUI"))));
    expect(JSON.parse((step.tx as { data: string }).data).sender).toBe(SUI_USER);
  });

  it.each(["SOLANA", "SUI"] as const)(
    "%s: refuses a message that calls another program than the connection",
    async family => {
      const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
      vi.mocked(buildMessage).mockResolvedValueOnce(NON_EVM[family].deposit);
      await expect(asKey(() => prepareBorrow(from(family)))).rejects.toMatchObject({
        code: "INTERNAL",
        retryable: false,
      });
      error.mockRestore();
    },
  );

  it("probes a chain whose message is built without a read, before any step", async () => {
    const near = pinnedSourceOf("near")?.adapter;
    vi.mocked(near?.probe as NonNullable<typeof near>["probe"] & object).mockRejectedValue(new Error("rpc down"));
    await expect(asKey(() => prepareWithdraw(from("NEAR")))).rejects.toMatchObject({
      code: "CHAIN_UNAVAILABLE",
      details: { chainKey: "near" },
    });
    expect(buildMessage).not.toHaveBeenCalled();
  });

  it("refuses an Ethereum-style NEAR account in the money market's own words", async () => {
    await expect(asKey(() => prepareSupply({ ...from("NEAR"), address: `0x${"1".repeat(40)}` }))).rejects.toMatchObject(
      {
        code: "INVALID_ADDRESS",
        message: "Money market actions from an Ethereum-style (0x) NEAR account aren't supported here.",
        details: { field: "address" },
      },
    );
  });

  it("refuses a Stellar or NEAR recipient that can't hold the token yet", async () => {
    vi.mocked(recipientReady).mockResolvedValue(false);
    await expect(asKey(() => prepareWithdraw(from("STELLAR")))).rejects.toMatchObject({
      code: "DESTINATION_NOT_READY",
    });
    expect(buildMessage).not.toHaveBeenCalled();
  });

  it("registers a NEAR recipient's storage first, from the NEAR wallet that sends the message", async () => {
    vi.mocked(recipientReady).mockResolvedValue(false);
    vi.mocked(buildMessage).mockResolvedValueOnce(NON_EVM.NEAR.message);
    const steps = nonEvm(await asKey(() => prepareWithdraw({ ...from("NEAR"), toAddress: "bob.near" })));
    expect(steps.map(({ kind }) => kind)).toEqual(["register", "withdraw"]);
    expect(steps[0]).toMatchObject({ chainKey: "near", chainType: "NEAR" });
    expect(steps[0].tx).toEqual({
      signerId: "alice.near",
      params: {
        contractId: usdcOn("NEAR").address,
        method: "storage_deposit",
        args: { account_id: "bob.near", registration_only: true },
        deposit: "1250000000000000000000",
        gas: expect.any(String),
      },
    });
  });

  it("refuses a payout to an unregistered NEAR account from any other family: that wallet can't register it", async () => {
    vi.mocked(recipientReady).mockResolvedValue(false);
    await expect(withdraw({ toChain: "near", toAddress: "bob.near" })).rejects.toMatchObject({
      code: "DESTINATION_NOT_READY",
    });
  });
});

describe("from Sonic, where the wallet router runs the calls in the user's own transaction", () => {
  const SONIC = "sonic";
  const ROUTER = spokeChainConfig.sonic.addresses.walletRouter;
  const SONIC_USDC = "0x29219dd400f2Bf60E5a23d13Be72B486D4038894";
  const onSonic = { chain: SONIC, token: "USDC" };
  const sentTx = (quote: MmQuote) => evm(quote).at(-1)?.tx;
  // Every step, in the order the wallet sends them, from the sender.
  const simulated = (quote: MmQuote) => {
    const txs = evm(quote).map(({ tx }) => tx);
    return [txs.at(-1)?.from, txs.map(({ to, value, data }) => ({ to, value: BigInt(value), data }))] as const;
  };

  it("supplies with an approve to the sender's own hub wallet, which pulls the token, and simulates the approve then the route", async () => {
    const quote = await supply(onSonic);
    const [approve, deposit] = evm(quote);
    expect(approve).toMatchObject({
      kind: "approve",
      chainId: 146,
      tx: { to: SONIC_USDC, data: approveCalldata(SONIC_USDC, HUB_WALLET, usdc(1)) },
      approves: { spender: HUB_WALLET, amount: "1" },
    });
    expect(deposit).toMatchObject({ kind: "supply", chainId: 146, tx: { from: ADDRESS, to: ROUTER, value: "0x0" } });
    expect(quote.batch).toMatchObject({ replaces: ["approve", "supply"] });
    expect(tokenAllowance).toHaveBeenCalledWith(SONIC, SONIC_USDC, ADDRESS, HUB_WALLET);
    // The route pulls on the approve: both run, in order, in one simulation; nothing goes to a spoke's.
    expect(simulateHubTxs).toHaveBeenCalledOnce();
    expect(simulateHubTxs).toHaveBeenCalledWith(ADDRESS, [
      { to: SONIC_USDC, value: 0n, data: approve?.tx.data },
      { to: ROUTER, value: 0n, data: deposit?.tx.data },
    ]);
    expect(simulateMmDeposit).not.toHaveBeenCalled();
    expect(await kept(quote)).toMatchObject({
      srcChainKey: SONIC,
      hubWallet: HUB_WALLET,
      hubCalldata: deposit?.tx.data,
    });
  });

  it("refuses, for good, a supply its Sonic RPC can't check with its approve, never sending it unchecked", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    vi.mocked(simulateHubTxs).mockResolvedValueOnce(undefined);
    await expect(supply(onSonic)).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      retryable: false,
      message: expect.stringContaining("eth_simulateV1"),
    });
    // The operator's to fix: alerted, by tool and reason, never by the RPC's URL.
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ alert: "moneyMarket_error", "gen_ai.tool.name": "sodax_mm_supply_prepare" }),
      expect.any(String),
    );
    error.mockRestore();
  });

  it("refuses a supply whose route the hub would revert once its approve is mined", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    vi.mocked(simulateHubTxs).mockResolvedValueOnce(false);
    await expect(supply(onSonic)).rejects.toMatchObject({
      code: "MONEY_MARKET_REJECTED",
      details: { reason: "hub_refused" },
    });
    warn.mockRestore();
  });

  it("refuses a deposit from Sonic built to anything but the wallet router as this server's fault", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    vi.mocked(buildMmDeposit).mockResolvedValueOnce({ data: "0x", to: HUB_WALLET, value: 0n });
    await expect(supply(onSonic)).rejects.toMatchObject({ code: "INTERNAL", retryable: false });
    error.mockRestore();
  });

  it("simulates the route once nothing is left to approve, and refuses what the hub would revert", async () => {
    vi.mocked(tokenAllowance).mockResolvedValue(usdc(1));
    const quote = await supply(onSonic);
    expect(evm(quote).map(({ kind }) => kind)).toEqual(["supply"]);
    expect(simulateHubTxs).toHaveBeenCalledWith(...simulated(quote));
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    vi.mocked(simulateHubTxs).mockResolvedValueOnce(false);
    await expect(supply(onSonic)).rejects.toMatchObject({
      code: "MONEY_MARKET_REJECTED",
      details: { reason: "hub_refused" },
    });
    warn.mockRestore();
  });

  it("wraps the native coin with the value sent: no approve, simulated at once", async () => {
    vi.mocked(walletBalance).mockResolvedValue(units(10, 18));
    const quote = await supply({ chain: SONIC, token: "S", amount: "2" });
    expect(evm(quote).map(({ kind }) => kind)).toEqual(["supply"]);
    expect(sentTx(quote)).toMatchObject({ to: ROUTER, value: `0x${units(2, 18).toString(16)}` });
    expect(tokenAllowance).not.toHaveBeenCalled();
    expect(simulateHubTxs).toHaveBeenCalledWith(...simulated(quote));
  });

  it("repays the position of the address on Sonic the same way", async () => {
    vi.mocked(tokenAllowance).mockResolvedValue(usdc(100));
    vi.mocked(positionOf).mockResolvedValue({
      chain: toChain(SONIC),
      address: ADDRESS,
      summary: summary({ hubWallet: HUB_WALLET }),
    });
    const quote = await asKey(() => prepareRepay({ ...onSonic, amount: "100", address: ADDRESS }));
    expect(positionOf).toHaveBeenCalledWith(SONIC, ADDRESS);
    expect(sentTx(quote)).toMatchObject({ to: ROUTER, value: "0x0" });
    expect(simulateHubTxs).toHaveBeenCalledWith(...simulated(quote));
  });

  it.each([
    ["withdraw", withdraw],
    ["borrow", borrow],
  ] as const)(
    "%ss by the router running the call list, simulated whole, paid out on Sonic",
    async (action, prepare) => {
      const quote = await prepare(onSonic);
      const [step] = evm(quote);
      expect(step).toMatchObject({ kind: action, chainId: 146, tx: { from: ADDRESS, to: ROUTER, value: "0x0" } });
      const record = await kept(quote);
      expect(routesCalls({ ...step.tx, value: 0n }, ADDRESS, record.relayData.payload)).toBe(true);
      expect(record).toMatchObject({ dstChainKey: SONIC, hubCalldata: step.tx.data });
      expect(simulateMmMessage).not.toHaveBeenCalled();
      expect(simulateHubTxs).toHaveBeenCalledWith(...simulated(quote));
    },
  );

  it("pays a withdraw out to a spoke, and refuses one the hub would revert", async () => {
    const quote = await withdraw({ ...onSonic, toChain: "arbitrum" });
    expect(await kept(quote)).toMatchObject({ dstChainKey: ARBITRUM });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    vi.mocked(simulateHubTxs).mockResolvedValueOnce(false);
    await expect(withdraw({ ...onSonic, toChain: "arbitrum" })).rejects.toMatchObject({
      code: "MONEY_MARKET_REJECTED",
      details: { reason: "hub_refused" },
    });
    warn.mockRestore();
  });

  it("supplies from Sonic into another position: the sender's hub wallet is approved and pulled into, the target's named", async () => {
    const TARGET = `0x${"3".repeat(40)}`;
    vi.mocked(userHubWallet).mockImplementation(async (chainKey, address) =>
      chainKey === SONIC && address === ADDRESS ? HUB_WALLET : TARGET,
    );
    const quote = await supply({ ...onSonic, toChain: "base" });
    const [approve, deposit] = evm(quote);
    expect(approve).toMatchObject({ approves: { spender: HUB_WALLET } });
    expect(tokenAllowance).toHaveBeenCalledWith(SONIC, SONIC_USDC, ADDRESS, HUB_WALLET);
    expect(mmInPayload).toHaveBeenCalledWith("supply", expect.objectContaining({ hubWallet: TARGET }));
    // The pull moves the token into the sender's hub wallet, which runs the list naming the target's.
    const { relayData } = await kept(quote);
    expect(lower(deposit.tx.data)).toContain(lower(HUB_WALLET.slice(2)));
    expect(lower(deposit.tx.data)).toContain(lower(TARGET.slice(2)));
    expect(lower(relayData.payload)).not.toContain(lower(HUB_WALLET.slice(2)));
  });

  it("supplies from a spoke to a position on Sonic, which a withdraw starts from", async () => {
    const quote = await supply({ toChain: SONIC });
    expect(quote.position).toMatchObject({ chain: { key: SONIC }, address: ADDRESS });
    expect(userHubWallet).toHaveBeenCalledWith(SONIC, ADDRESS);
  });
});

describe("a payout across address families", () => {
  const unchecked = { held: usdc(5000), rateLimit: null, rateLimitUnchecked: true as const, available: usdc(5000) };

  it("needs toAddress: an EVM address is no address on Solana, nor a Solana one on Arbitrum", async () => {
    await expect(withdraw({ toChain: SOLANA })).rejects.toMatchObject({
      code: "INVALID_ADDRESS",
      message: "Preparing a money market action needs toAddress.",
      details: { field: "toAddress", missing: ["toAddress"] },
    });
    await expect(withdraw({ toChain: SOLANA, toAddress: ADDRESS })).rejects.toMatchObject({
      code: "INVALID_ADDRESS",
      details: { field: "toAddress" },
    });
    holds();
    await expect(
      asKey(() =>
        prepareBorrow({ chain: SOLANA, token: "USDC", amount: "1", address: SOLANA_USER, toChain: "arbitrum" }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_ADDRESS", details: { missing: ["toAddress"] } });
    expect(reserveFor).not.toHaveBeenCalled();
  });

  it("pays out to Solana from an EVM chain, and says its rate limit wasn't checked", async () => {
    vi.mocked(payoutRoom).mockResolvedValue(unchecked);
    const token = packagedToken(SOLANA, "USDC");
    const quote = await withdraw({ toChain: SOLANA, toAddress: SOLANA_USER });
    expect(quote).toMatchObject({
      chain: { key: ARBITRUM },
      receive: { chain: { key: SOLANA }, address: token.address, amount: "100" },
      toAddress: SOLANA_USER,
      payoutUnchecked: "rate_limit",
    });
    expect(payoutRoom).toHaveBeenCalledWith(SOLANA, token.address);
    // Signed on Arbitrum, as an EVM message.
    expect(lower(evm(quote)[0].tx.to)).toBe(lower(CONNECTION));
    const payload = mmOutPayload("withdraw", {
      hubWallet: HUB_WALLET,
      dstChainKey: SOLANA,
      dstAddress: SOLANA_USER,
      token: token.address,
      amount: usdc(100),
    });
    expect(await kept(quote)).toMatchObject({ dstChainKey: SOLANA, relayData: { payload } });
  });

  it("leaves a payout to an EVM chain, whose rate limit was read, unmarked", async () => {
    expect(await withdraw({ toChain: "base" })).not.toHaveProperty("payoutUnchecked");
  });

  it("still refuses more than SODAX holds for a chain whose rate limit can't be read", async () => {
    vi.mocked(payoutRoom).mockResolvedValue({ ...unchecked, held: usdc(50), available: usdc(50) });
    await expect(withdraw({ toChain: SOLANA, toAddress: SOLANA_USER })).rejects.toMatchObject({
      code: "AMOUNT_TOO_LARGE",
      details: { reason: "payout_held", maxAmount: "50" },
    });
  });

  it("pays out to Stellar only once the recipient's account and trustline are read", async () => {
    const recipient = NON_EVM.STELLAR.address;
    const token = packagedToken("stellar", "USDC");
    const quote = await withdraw({ toChain: "stellar", toAddress: recipient });
    expect(recipientReady).toHaveBeenCalledWith("STELLAR", token.address, recipient, units(100, token.decimals));
    expect(quote).toMatchObject({ receive: { chain: { key: "stellar" } }, toAddress: recipient });
    await expect(withdraw({ toChain: "stellar", toAddress: ADDRESS })).rejects.toMatchObject({
      code: "INVALID_ADDRESS",
      details: { field: "toAddress" },
    });
  });
});
