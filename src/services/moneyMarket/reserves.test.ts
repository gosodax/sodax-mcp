import { beforeEach, describe, expect, it, vi } from "vitest";
import { toChain } from "../shared/resolver.js";
import { MM_SNAPSHOT_MAX_AGE_MS, mmReserves, spokeRateLimit, vaultShares } from "../sodax.js";
import {
  ARBITRUM,
  ARB_USDC,
  BASE,
  BASE_USDC,
  ETH_RESERVE,
  ETH_VAULT,
  ORPHAN_RESERVE,
  RESERVES,
  SOLANA,
  USDC_RESERVE,
  USDC_VAULT,
  packagedToken,
  reserve,
  sharesOf,
  units,
} from "./__fixtures__/reads.js";
import { MM_LATEST_SEND_MS } from "./records.js";
import {
  capLeft,
  capOffered,
  clearMarketsCache,
  listMarkets,
  payoutRoom,
  reserveFor,
  supplyRoom,
  tokensOf,
} from "./reserves.js";

vi.mock("../sodax.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../sodax.js")>()),
  mmReserves: vi.fn(),
  vaultShares: vi.fn(),
  spokeRateLimit: vi.fn(),
}));
// The vault token test is the SDK's own config.
const actual = await vi.importActual<typeof import("../sodax.js")>("../sodax.js");
await actual.initSodax();

const paysOut = vi.hoisted(() => ({ chains: [] as string[] }));
vi.mock("./sources.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./sources.js")>()),
  mmChains: () => paysOut.chains.map(toChain),
}));

const limit = (available: number, max = 30_000) => ({
  available: units(available, 6),
  max: units(max, 6),
  ratePerSecond: 2_777_777n,
});

beforeEach(() => {
  paysOut.chains = [ARBITRUM, BASE];
  clearMarketsCache();
  vi.mocked(mmReserves).mockReset().mockResolvedValue(RESERVES);
  vi.mocked(vaultShares)
    .mockReset()
    .mockImplementation(async vault => sharesOf(vault));
  vi.mocked(spokeRateLimit).mockReset().mockResolvedValue(limit(30_000));
});

const symbols = (markets: { reserve: { symbol: string } }[]) => markets.map(market => market.reserve.symbol);

describe("the reserve list", () => {
  it("joins each reserve to the chain tokens that map to its vault", async () => {
    const markets = await listMarkets();
    expect(symbols(markets)).toEqual(["sodaUSDC", "sodaETH", "sodahyTB"]);
    const [usdc] = markets;
    expect(usdc.chains).toHaveLength(tokensOf(USDC_VAULT).length);
    expect(usdc.chains.find(({ chain }) => chain.key === ARBITRUM)?.token).toEqual({
      address: ARB_USDC.address,
      symbol: "USDC",
      decimals: 6,
    });
  });

  it("marks a reserve no packaged token maps to as read-only, with no chain", async () => {
    const orphan = (await listMarkets()).find(market => market.reserve === ORPHAN_RESERVE);
    expect(orphan).toMatchObject({ readOnly: true, chains: [] });
  });

  it("lists bnUSD's reserve with its chains, open to both actions", async () => {
    const bnUsd = reserve({ vault: packagedToken(ARBITRUM, "bnUSD").vault, symbol: "sodabnUSD" });
    vi.mocked(mmReserves).mockResolvedValue([...RESERVES, bnUsd]);
    const listed = (await listMarkets()).find(market => market.reserve === bnUsd);
    expect(listed?.readOnly).toBe(false);
    expect(listed?.chains.map(({ chain }) => chain.key)).toContain(ARBITRUM);
    for (const action of ["supply", "borrow"] as const) {
      expect(symbols(await listMarkets({ action }))).toContain("sodabnUSD");
    }
  });

  it("reads no chain's figures for a full list", async () => {
    const [usdc] = await listMarkets();
    expect(usdc.chains[0]).not.toHaveProperty("supply");
    expect(usdc.chains[0]).not.toHaveProperty("payout");
    expect(vaultShares).not.toHaveBeenCalled();
    expect(spokeRateLimit).not.toHaveBeenCalled();
  });

  // The reserves' own half minute is `mmReserves`'s (sodax.moneyMarket.test.ts): nothing here holds them longer.
  it("reads a vault's shares and a chain's rate limit once for calls 30 seconds apart, and again after", async () => {
    vi.useFakeTimers();
    try {
      await Promise.all([listMarkets({ token: "USDC" }), listMarkets({ token: "USDC" })]);
      vi.advanceTimersByTime(29_000);
      await listMarkets({ token: "USDC" });
      expect(vaultShares).toHaveBeenCalledTimes(1);
      const limits = vi.mocked(spokeRateLimit).mock.calls.length;
      vi.advanceTimersByTime(31_000);
      await listMarkets({ token: "USDC" });
      expect(mmReserves).toHaveBeenCalledTimes(4);
      expect(vaultShares).toHaveBeenCalledTimes(2);
      expect(spokeRateLimit).toHaveBeenCalledTimes(limits * 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails as the reserves' read does, and keeps nothing of it", async () => {
    vi.mocked(mmReserves).mockRejectedValueOnce(new Error("rpc down"));
    await expect(listMarkets()).rejects.toThrow("rpc down");
    expect(await listMarkets()).toHaveLength(3);
  });
});

describe("a listing narrowed by chain or token", () => {
  it("keeps the reserves with a token on the chain, and that chain's rows", async () => {
    const markets = await listMarkets({ chain: "arbitrum" });
    expect(symbols(markets)).toEqual(["sodaUSDC", "sodaETH"]);
    expect(markets.flatMap(market => market.chains).every(({ chain }) => chain.key === ARBITRUM)).toBe(true);
  });

  it("keeps a token's reserve on every chain it is on, by a chain token's symbol or the reserve's", async () => {
    const bySymbol = await listMarkets({ token: "usdc" });
    expect(symbols(bySymbol)).toEqual(["sodaUSDC"]);
    expect(bySymbol[0].chains).toHaveLength(tokensOf(USDC_VAULT).length);
    expect(symbols(await listMarkets({ token: "sodaETH" }))).toEqual(["sodaETH"]);
    expect(symbols(await listMarkets({ token: ARB_USDC.address }))).toEqual(["sodaUSDC"]);
  });

  it("keeps the one token named on the chain asked for", async () => {
    const [usdc, ...rest] = await listMarkets({ chain: "arbitrum", token: "USDC" });
    expect(rest).toEqual([]);
    expect(usdc.chains.map(({ token }) => token.address)).toEqual([ARB_USDC.address]);
    expect(await listMarkets({ chain: "arbitrum", token: "NOPE" })).toEqual([]);
  });

  it("gives what a chain can still take and pay out: the vault's share under the chain's rate limit", async () => {
    vi.mocked(vaultShares).mockImplementation(async vault =>
      sharesOf(vault, {
        [ARBITRUM]: { room: units(250, 6), held: units(6001, 6) },
        [BASE]: { supported: false, room: 0n, held: units(616, 6) },
      }),
    );
    vi.mocked(spokeRateLimit).mockImplementation(async chainKey =>
      chainKey === ARBITRUM ? limit(1000) : limit(30_000),
    );
    const [{ chains }] = await listMarkets({ token: "USDC" });
    const on = (key: string) => chains.find(({ chain }) => chain.key === key);
    expect(on(ARBITRUM)).toMatchObject({
      supply: { supported: true, room: units(250, 6) },
      payout: { held: units(6001, 6), available: units(1000, 6), rateLimit: limit(1000) },
    });
    // The rate limit has more than the vault holds for Base: the share binds.
    expect(on(BASE)).toMatchObject({
      supply: { supported: false, room: 0n },
      payout: { held: units(616, 6), available: units(616, 6) },
    });
    expect(spokeRateLimit).toHaveBeenCalledWith(BASE, BASE_USDC.address);
  });

  it("shows no figures on a chain no action reaches here, as an action from or to there is refused", async () => {
    const [{ chains }] = await listMarkets({ token: "USDC" });
    expect(chains.find(({ chain }) => chain.key === "sui")).toMatchObject({ supply: null, payout: null });
    expect(chains.find(({ chain }) => chain.key === ARBITRUM)?.supply).toMatchObject({ supported: true });
  });

  it("bounds a chain's supply room by the reserve's cap where that is smaller", async () => {
    // Room for 100 in all, under every chain's 1,000 in the vault; no interest, so the figure is exact.
    const nearlyFull = { ...USDC_RESERVE, supplyCap: units(300_100), supplyApyPercent: 0 };
    vi.mocked(mmReserves).mockResolvedValue([nearlyFull, ETH_RESERVE, ORPHAN_RESERVE]);
    const [{ chains }] = await listMarkets({ token: "USDC" });
    expect(chains.find(({ chain }) => chain.key === ARBITRUM)?.supply).toEqual({
      supported: true,
      room: units(100, 6),
    });
    // A chain the vault takes nothing from stays at nothing.
    vi.mocked(vaultShares).mockImplementation(async vault =>
      sharesOf(vault, { [BASE]: { supported: false, room: 0n } }),
    );
    clearMarketsCache();
    const [{ chains: again }] = await listMarkets({ token: "USDC" });
    expect(again.find(({ chain }) => chain.key === BASE)?.supply).toEqual({ supported: false, room: 0n });
  });

  it("reads a rate limit only on a chain an action reaches", async () => {
    const [{ chains }] = await listMarkets({ token: "USDC" });
    expect(chains.find(({ chain }) => chain.key === SOLANA)).toMatchObject({ supply: null, payout: null });
    expect(
      vi
        .mocked(spokeRateLimit)
        .mock.calls.map(([chainKey]) => chainKey)
        .sort(),
    ).toEqual([BASE, ARBITRUM].sort());
  });

  it("marks what a chain off EVM pays out as unchecked against its rate limit, which can't be read there", async () => {
    paysOut.chains = [ARBITRUM, SOLANA];
    vi.mocked(spokeRateLimit).mockImplementation(async chainKey => (chainKey === SOLANA ? null : limit(1000)));
    const [{ chains }] = await listMarkets({ token: "USDC" });
    const solana = chains.find(({ chain }) => chain.key === SOLANA);
    expect(solana?.payout).toEqual({
      held: units(5000, 6),
      rateLimit: null,
      rateLimitUnchecked: true,
      available: units(5000, 6),
    });
    expect(chains.find(({ chain }) => chain.key === ARBITRUM)?.payout).not.toHaveProperty("rateLimitUnchecked");
    expect(await payoutRoom(SOLANA, packagedToken(SOLANA, "USDC").address)).toMatchObject({
      rateLimit: null,
      rateLimitUnchecked: true,
    });
  });

  it("starts a chain's rate limit read with the vault's shares, not after them", async () => {
    let answer: (shares: never[]) => void = () => undefined;
    vi.mocked(vaultShares).mockReturnValue(new Promise(resolve => (answer = resolve)));
    const listing = listMarkets({ chain: "arbitrum", token: "USDC" });
    await vi.waitFor(() => expect(vaultShares).toHaveBeenCalled());
    expect(spokeRateLimit).toHaveBeenCalledWith(ARBITRUM, ARB_USDC.address);
    answer([]);
    await listing;
  });

  it("shows a rate limit that couldn't be read as unread, not as nothing to pay out", async () => {
    vi.mocked(spokeRateLimit).mockImplementation(async chainKey => {
      if (chainKey === BASE) throw new Error("rpc down");
      return limit(30_000);
    });
    const [{ chains }] = await listMarkets({ token: "USDC" });
    expect(chains.find(({ chain }) => chain.key === BASE)).toMatchObject({ payout: null, payoutUnread: true });
    expect(chains.find(({ chain }) => chain.key === ARBITRUM)?.payout?.available).toBe(units(5000, 6));
  });

  it("takes a chain with no rate limit, or none set for the token, as bounded by the vault's share", async () => {
    vi.mocked(spokeRateLimit).mockImplementation(async chainKey =>
      chainKey === BASE ? null : { available: 0n, max: 0n, ratePerSecond: 0n },
    );
    const [{ chains }] = await listMarkets({ token: "USDC" });
    for (const key of [ARBITRUM, BASE]) {
      expect(chains.find(({ chain }) => chain.key === key)?.payout?.available).toBe(units(5000, 6));
    }
  });

  it("counts a share in the token's own decimals where the vault counts it otherwise", async () => {
    vi.mocked(vaultShares).mockImplementation(async vault =>
      sharesOf(vault, { [ARBITRUM]: { decimals: 18, room: units(250), held: units(6001) + 1n } }),
    );
    expect(await supplyRoom(ARBITRUM, ARB_USDC.address)).toEqual({ supported: true, room: units(250, 6) });
    expect((await payoutRoom(ARBITRUM, ARB_USDC.address)).held).toBe(units(6001, 6));
  });

  it("fails as the vault's read does", async () => {
    vi.mocked(vaultShares).mockRejectedValue(new Error("hub down"));
    await expect(listMarkets({ token: "USDC" })).rejects.toThrow("hub down");
  });

  it("refuses a chain the money market isn't on", async () => {
    await expect(listMarkets({ chain: "atlantis" })).rejects.toMatchObject({ code: "UNSUPPORTED_CHAIN" });
  });
});

describe("the action filter", () => {
  const closedFor = async (action: "supply" | "borrow", over: Parameters<typeof reserve>[0]) => {
    clearMarketsCache();
    vi.mocked(mmReserves).mockResolvedValue([reserve(over), reserve({ vault: ETH_VAULT, symbol: "sodaETH" })]);
    return symbols(await listMarkets({ action }));
  };

  it("keeps for a supply the reserves that are active, not frozen or paused, and under their cap", async () => {
    expect(await closedFor("supply", {})).toEqual(["sodaUSDC", "sodaETH"]);
    expect(await closedFor("supply", { frozen: true })).toEqual(["sodaETH"]);
    expect(await closedFor("supply", { paused: true })).toEqual(["sodaETH"]);
    expect(await closedFor("supply", { active: false })).toEqual(["sodaETH"]);
    expect(await closedFor("supply", { totalSupplied: units(1_000_000) })).toEqual(["sodaETH"]);
    expect(await closedFor("supply", { supplyCap: null, totalSupplied: units(9_000_000) })).toEqual([
      "sodaUSDC",
      "sodaETH",
    ]);
    // Borrowing off or no liquidity doesn't close a supply.
    expect(await closedFor("supply", { borrowingEnabled: false, availableLiquidity: 0n })).toHaveLength(2);
  });

  it("keeps for a borrow the reserves with borrowing on, liquidity left and room under the borrow cap", async () => {
    expect(await closedFor("borrow", {})).toEqual(["sodaUSDC", "sodaETH"]);
    expect(await closedFor("borrow", { borrowingEnabled: false })).toEqual(["sodaETH"]);
    expect(await closedFor("borrow", { availableLiquidity: 0n })).toEqual(["sodaETH"]);
    expect(await closedFor("borrow", { frozen: true })).toEqual(["sodaETH"]);
    expect(await closedFor("borrow", { totalBorrowed: units(500_000) })).toEqual(["sodaETH"]);
    // A full supply cap doesn't close a borrow.
    expect(await closedFor("borrow", { totalSupplied: units(1_000_000) })).toHaveLength(2);
  });

  it("leaves a read-only reserve out: nothing here acts on it", async () => {
    expect(symbols(await listMarkets({ action: "supply" }))).toEqual(["sodaUSDC", "sodaETH"]);
  });
});

describe("one token's reserve and rooms", () => {
  it("finds the reserve a chain's token maps to, however its address is spelled", async () => {
    expect(await reserveFor(ARBITRUM, ARB_USDC.address.toLowerCase())).toBe(USDC_RESERVE);
  });

  it("refuses a token the money market doesn't list on that chain, or the pool has no reserve for", async () => {
    await expect(reserveFor(ARBITRUM, `0x${"9".repeat(40)}`)).rejects.toMatchObject({ code: "UNKNOWN_TOKEN" });
    await expect(supplyRoom(BASE, ARB_USDC.address)).rejects.toMatchObject({ code: "UNKNOWN_TOKEN" });
    vi.mocked(mmReserves).mockResolvedValue([ORPHAN_RESERVE]);
    await expect(reserveFor(ARBITRUM, ARB_USDC.address)).rejects.toMatchObject({ code: "UNKNOWN_TOKEN" });
  });

  it("reads the rate limit and the vault's share afresh for each room, after a listing kept them", async () => {
    vi.mocked(spokeRateLimit).mockResolvedValueOnce(limit(1000)).mockResolvedValueOnce(limit(400));
    expect((await payoutRoom(ARBITRUM, ARB_USDC.address)).available).toBe(units(1000, 6));
    expect((await payoutRoom(ARBITRUM, ARB_USDC.address)).available).toBe(units(400, 6));
    expect(vaultShares).toHaveBeenCalledTimes(2);
    // Another payout took most of the vault's share since the listing read it.
    await listMarkets({ chain: "arbitrum", token: "USDC" });
    vi.mocked(spokeRateLimit).mockResolvedValue(limit(30_000));
    vi.mocked(vaultShares).mockImplementation(async vault =>
      sharesOf(vault, { [ARBITRUM]: { room: units(5, 6), held: units(7, 6) } }),
    );
    expect((await payoutRoom(ARBITRUM, ARB_USDC.address)).held).toBe(units(7, 6));
    expect(await supplyRoom(ARBITRUM, ARB_USDC.address)).toEqual({ supported: true, room: units(5, 6) });
  });

  it("reads a payout room's rate limit afresh, after a listing kept one", async () => {
    vi.mocked(spokeRateLimit).mockResolvedValueOnce(limit(1000)).mockResolvedValueOnce(limit(400));
    await listMarkets({ chain: "arbitrum", token: "USDC" });
    expect((await payoutRoom(ARBITRUM, ARB_USDC.address)).available).toBe(units(400, 6));
    expect(spokeRateLimit).toHaveBeenCalledTimes(2);
  });

  it("fails a payout room as the chain whose read failed: the payout chain's rate limit, the hub's vault", async () => {
    vi.mocked(spokeRateLimit).mockRejectedValue(new Error("rpc down"));
    await expect(payoutRoom(ARBITRUM, ARB_USDC.address)).rejects.toMatchObject({
      code: "CHAIN_UNAVAILABLE",
      message: "Couldn't read Arbitrum right now.",
      details: { chainKey: ARBITRUM },
    });
    clearMarketsCache();
    vi.mocked(spokeRateLimit).mockResolvedValue(limit(30_000));
    vi.mocked(vaultShares).mockRejectedValue(new Error("rpc down"));
    await expect(payoutRoom(ARBITRUM, ARB_USDC.address)).rejects.toMatchObject({
      code: "CHAIN_UNAVAILABLE",
      message: "Couldn't read Sonic right now.",
      details: { chainKey: "sonic" },
    });
  });

  it("takes a token the vault's read doesn't name as one it takes nothing of", async () => {
    vi.mocked(vaultShares).mockResolvedValue([]);
    expect(await supplyRoom(ARBITRUM, ARB_USDC.address)).toEqual({ supported: false, room: 0n });
  });

  it("bounds the vault token itself on Sonic by nothing of the vault's: it moves as it is", async () => {
    vi.mocked(vaultShares).mockResolvedValue([]);
    vi.mocked(spokeRateLimit).mockResolvedValue(null);
    // sodaUSDC on Sonic is USDC's vault.
    expect(await supplyRoom("sonic", USDC_VAULT)).toEqual({ supported: true, room: null });
    expect(await payoutRoom("sonic", USDC_VAULT)).toEqual({ held: null, rateLimit: null, available: null });
    // The token the vault holds a share of for Sonic is bounded by that share, as anywhere.
    const sonicUsdc = "0x29219dd400f2Bf60E5a23d13Be72B486D4038894";
    expect(await supplyRoom("sonic", sonicUsdc)).toEqual({ supported: false, room: 0n });
    expect(await payoutRoom("sonic", sonicUsdc)).toMatchObject({ held: 0n, available: 0n });
  });
});

describe("a cap's room offered", () => {
  // Totals of a few base units round the parts away: what is offered still passes the check (a send window of interest,
  // rounded up) when prepared again at the window's end from a snapshot 30 s old, the total grown and rounded up.
  const SECONDS = BigInt((MM_LATEST_SEND_MS + MM_SNAPSHOT_MAX_AGE_MS) / 1000);
  it.each(
    [1, 7, 12_345, 4_999_999, 99_999_999, 300_000_000].flatMap(total =>
      [0.5, 4.2, 20].map(apy => [total, apy] as const),
    ),
  )("passes the check later at a total of %s base units and an APY of %s", (total, apy) => {
    const used = BigInt(total);
    // Room past what the window's interest alone takes.
    const cap = used + used / 100n + 1_000n;
    for (const action of ["supply", "borrow"] as const) {
      const at = (total: bigint) =>
        reserve(
          action === "supply"
            ? { supplyCap: cap, totalSupplied: total, supplyApyPercent: apy }
            : { borrowCap: cap, totalBorrowed: total, borrowApyPercent: apy },
        );
      const offered = capOffered(at(used), action) ?? 0n;
      const scale = 100_000n * 365n * 24n * 3600n;
      const grownIn = (seconds: bigint) =>
        used + (used * BigInt(Math.round(apy * 1000)) * seconds + scale - 1n) / scale;
      expect(offered, action).toBeLessThanOrEqual(capLeft(at(grownIn(SECONDS)), action, MM_LATEST_SEND_MS) ?? 0n);
      // And what the check lets through fits the pool when sent at the latest, its total grown and rounded up.
      const room = capLeft(at(used), action, MM_LATEST_SEND_MS) ?? 0n;
      expect(room + grownIn(BigInt(MM_LATEST_SEND_MS / 1000)), action).toBeLessThanOrEqual(cap);
    }
  });
});
