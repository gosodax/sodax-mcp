import { beforeEach, describe, expect, it, vi } from "vitest";
import { ActionError } from "../shared/errors.js";
import { toChain } from "../shared/resolver.js";
import { parseUnits } from "../shared/units.js";
import { walletBalance } from "../sodax.js";
import { ARBITRUM, ARB_USDC, USDC_RESERVE, reserve, row, summary, units } from "./__fixtures__/reads.js";
import {
  type ChainSide,
  checkBalance,
  checkBorrowPower,
  checkHealthFactor,
  checkPayout,
  checkReserve,
  checkSupplyRoom,
  checkWithin,
  mostOut,
  positionAmount,
  toChainUnits,
  toVaultUnits,
  withinAll,
} from "./guards.js";
import { payoutRoom, supplyRoom } from "./reserves.js";

vi.mock("../sodax.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../sodax.js")>()),
  walletBalance: vi.fn(),
}));
vi.mock("./reserves.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./reserves.js")>()),
  supplyRoom: vi.fn(),
  payoutRoom: vi.fn(),
}));

// USDC on Arbitrum: 6 decimals against the reserve's 18.
const SIDE: ChainSide = { chain: toChain(ARBITRUM), token: ARB_USDC };
const usdc = (tokens: number) => units(tokens, 6);
const ADDRESS = `0x${"1".repeat(40)}`;

const refusalOf = async (run: () => unknown) => {
  try {
    await run();
  } catch (error) {
    return error as {
      code: string;
      message: string;
      explain?: string;
      details: Record<string, unknown>;
      recovery?: unknown;
    };
  }
  throw new Error("not refused");
};

const room = (held: number, available = held, max = 30_000) => ({
  held: usdc(held),
  rateLimit: { available: usdc(available), max: usdc(max), ratePerSecond: usdc(1) },
  available: usdc(Math.min(held, available)),
});

beforeEach(() => {
  vi.mocked(walletBalance).mockReset();
  vi.mocked(supplyRoom).mockReset().mockResolvedValue({ supported: true, room: null });
  vi.mocked(payoutRoom).mockReset().mockResolvedValue(room(5000));
});

describe("units", () => {
  it("counts a 6-decimal chain amount in the reserve's 18 and back, rounding down", () => {
    expect(toVaultUnits(1_500_000n, SIDE, USDC_RESERVE)).toBe(1_500_000_000_000_000_000n);
    expect(toChainUnits(1_500_000_999_999_999_999n, USDC_RESERVE, SIDE)).toBe(1_500_000n);
    expect(toChainUnits(999_999_999_999n, USDC_RESERVE, SIDE)).toBe(0n);
  });
});

describe("the reserve's state", () => {
  it.each([
    ["inactive", { active: false }, "withdraw"],
    ["paused", { paused: true }, "repay"],
    ["frozen", { frozen: true }, "supply"],
    ["frozen", { frozen: true }, "borrow"],
    ["borrowing_off", { borrowingEnabled: false }, "borrow"],
  ] as const)("refuses with %s in words", async (reason, over, action) => {
    const refusal = await refusalOf(() => checkReserve(reserve(over), action, usdc(1), SIDE));
    expect(refusal).toMatchObject({ code: "RESTRICTED_TOKEN", details: { reason, field: "token" } });
    expect(refusal.message).toContain("USDC");
  });

  it("lets a withdraw and a repay through a frozen reserve", () => {
    expect(() => checkReserve(reserve({ frozen: true }), "withdraw", usdc(1), SIDE)).not.toThrow();
    expect(() => checkReserve(reserve({ frozen: true }), "repay", usdc(1), SIDE)).not.toThrow();
  });

  it("refuses a supply over the cap with the room left, in the chain token's units", async () => {
    // No interest: the room offered is the room now.
    const capped = reserve({ supplyCap: units(300_100), totalSupplied: units(300_000), supplyApyPercent: 0 });
    expect(() => checkReserve(capped, "supply", usdc(100), SIDE)).not.toThrow();
    const refusal = await refusalOf(() => checkReserve(capped, "supply", usdc(101), SIDE));
    expect(refusal).toMatchObject({
      code: "AMOUNT_TOO_LARGE",
      details: { reason: "supply_cap", field: "amount", maxAmount: "100" },
    });
    expect(refusal.message).toContain("100 USDC");
  });

  it("refuses any supply at the cap, with nothing to ask for", async () => {
    const full = reserve({ supplyCap: units(300_000), totalSupplied: units(300_001) });
    const refusal = await refusalOf(() => checkReserve(full, "supply", usdc(1), SIDE));
    expect(refusal).toMatchObject({ details: { reason: "supply_cap", maxAmount: "0" } });
    expect(refusal.recovery).toBeUndefined();
  });

  it("refuses a borrow over the borrow cap", async () => {
    const capped = reserve({ borrowCap: units(100_050), totalBorrowed: units(100_000), borrowApyPercent: 0 });
    const refusal = await refusalOf(() => checkReserve(capped, "borrow", usdc(60), SIDE));
    expect(refusal).toMatchObject({ code: "AMOUNT_TOO_LARGE", details: { reason: "borrow_cap", maxAmount: "50" } });
  });

  // The pool weighs a cap against the total with interest to the block: an amount offered at the room now would be
  // refused by the next prepare, and by the pool when the build runs. Over a spread of APYs, as rounding differs.
  const SNAPSHOT_SEC = 30n;
  const WINDOW_SEC = 35n * 60n;
  it.each(
    (["supply", "borrow"] as const).flatMap(action => [0.01, 1, 4, 4.2, 6.5, 20].map(apy => [action, apy] as const)),
  )(
    "offers a %s over the cap, at an APY of %s, an amount that still fits once the total earned interest",
    async (action, apy) => {
      const used = units(300_000);
      const cap = units(300_100);
      const at = (total: bigint) =>
        reserve(
          action === "supply"
            ? { supplyCap: cap, totalSupplied: total, supplyApyPercent: apy }
            : { borrowCap: cap, totalBorrowed: total, borrowApyPercent: apy },
        );
      // The total so many seconds on, at the APY: at least what accrues.
      const grownBy = (seconds: bigint) =>
        used + (used * BigInt(Math.round(apy * 1000)) * seconds) / (100_000n * 525_600n * 60n);
      const refusal = await refusalOf(() => checkReserve(at(used), action, usdc(101), SIDE));
      const offered = parseUnits(String(refusal.details?.maxAmount), 6);
      expect(offered).toBeLessThan(usdc(100));
      expect(offered).toBeGreaterThan(usdc(90));
      // Offered from a snapshot up to 30 s old, then prepared again at the end of the send window: it passes.
      expect(() => checkReserve(at(grownBy(SNAPSHOT_SEC + WINDOW_SEC)), action, offered, SIDE)).not.toThrow();
      // Then sent at the latest, it still fits the pool's own sum, in the reserve's 18 decimals.
      expect(offered * 10n ** 12n + grownBy(SNAPSHOT_SEC + 2n * WINDOW_SEC)).toBeLessThanOrEqual(cap);
      // An amount asked is held to the room once a build sent at the latest runs: the room now exactly is refused.
      if (apy >= 1) await refusalOf(() => checkReserve(at(used), action, usdc(100), SIDE));
    },
  );

  // Each bound offers its own most: only the lesser passes the other.
  it.each([
    ["the cap", { borrowCap: units(100_050), availableLiquidity: units(80) }, "50", "borrow_cap"],
    ["the liquidity", { borrowCap: units(100_080), availableLiquidity: units(50) }, "50", "liquidity"],
  ] as const)(
    "offers a borrow over both its cap and the liquidity the lesser, here %s",
    async (_, at, most, reason) => {
      const both = reserve({ ...at, totalBorrowed: units(100_000), borrowApyPercent: 0 });
      const refusal = await refusalOf(() => checkReserve(both, "borrow", usdc(90), SIDE));
      expect(refusal).toMatchObject({ details: { reason, maxAmount: most } });
      expect(() => checkReserve(both, "borrow", usdc(Number(most)), SIDE)).not.toThrow();
    },
  );

  it.each(["borrow", "withdraw"] as const)("refuses a %s above the pool's liquidity", async action => {
    const short = reserve({ availableLiquidity: units(10) + 999n });
    const refusal = await refusalOf(() => checkReserve(short, action, usdc(11), SIDE));
    expect(refusal).toMatchObject({ code: "AMOUNT_TOO_LARGE", details: { reason: "liquidity", maxAmount: "10" } });
    expect(() => checkReserve(short, "supply", usdc(11), SIDE)).not.toThrow();
  });
});

describe("the chain's share of the vault", () => {
  it("refuses a chain whose token the vault doesn't take", async () => {
    vi.mocked(supplyRoom).mockResolvedValue({ supported: false, room: 0n });
    const refusal = await refusalOf(() => checkSupplyRoom(SIDE, usdc(1)));
    expect(refusal).toMatchObject({ code: "RESTRICTED_TOKEN", details: { reason: "vault_unsupported" } });
    expect(refusal.message).toContain("Arbitrum");
  });

  it("refuses more than the chain's room, and takes anything where there is no cap", async () => {
    vi.mocked(supplyRoom).mockResolvedValue({ supported: true, room: usdc(25) });
    await expect(checkSupplyRoom(SIDE, usdc(25))).resolves.toBeUndefined();
    const refusal = await refusalOf(() => checkSupplyRoom(SIDE, usdc(26)));
    expect(refusal).toMatchObject({ code: "AMOUNT_TOO_LARGE", details: { reason: "vault_room", maxAmount: "25" } });
    vi.mocked(supplyRoom).mockResolvedValue({ supported: true, room: null });
    await expect(checkSupplyRoom(SIDE, usdc(1_000_000))).resolves.toBeUndefined();
  });

  it("is CHAIN_UNAVAILABLE when the vault can't be read", async () => {
    vi.mocked(supplyRoom).mockRejectedValue(new Error("rpc down"));
    await expect(checkSupplyRoom(SIDE, usdc(1))).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE", retryable: true });
  });
});

describe("a payout", () => {
  it("passes what the chain holds and its rate limit lets out", async () => {
    await expect(checkPayout(SIDE, usdc(5000))).resolves.toEqual(room(5000));
    expect(payoutRoom).toHaveBeenCalledTimes(1);
  });

  it("refuses more than the vault holds of the chain's token, offering what it holds", async () => {
    vi.mocked(payoutRoom).mockResolvedValue(room(600));
    const refusal = await refusalOf(() => checkPayout(SIDE, usdc(700)));
    expect(refusal).toMatchObject({
      code: "AMOUNT_TOO_LARGE",
      details: { reason: "payout_held", maxAmount: "600" },
      recovery: {
        kind: "pick",
        field: "amount",
        question: "Do you want 600 USDC instead?",
        choices: [{ label: "600 USDC", change: { set: { amount: "600" } } }],
      },
    });
    // The other chains are listed, not read here.
    expect(refusal.explain).toContain("sodax_mm_markets with this token and no chain");
    expect(vi.mocked(payoutRoom).mock.calls.map(([chainKey]) => chainKey)).toEqual([ARBITRUM]);
  });

  it("refuses more than the rate limit lets out now, with how long the refill takes", async () => {
    vi.mocked(payoutRoom).mockResolvedValue(room(5000, 100));
    const refusal = await refusalOf(() => checkPayout(SIDE, usdc(160)));
    expect(refusal).toMatchObject({
      code: "AMOUNT_TOO_LARGE",
      details: { reason: "rate_limit", maxAmount: "100", refillSec: 60 },
      recovery: {
        kind: "pick",
        field: "amount",
        question: "Do you want 100 USDC instead?",
        choices: [{ label: "100 USDC", change: { set: { amount: "100" } } }],
      },
    });
    expect(refusal.explain).toContain("the amount fits in about 1 minutes");
    expect(refusal.explain).toContain("sodax_mm_markets");
    expect(refusal.message).toContain("shared by every user");
  });

  it("names the rate limit beside the vault when it is the tighter bound now", async () => {
    vi.mocked(payoutRoom).mockResolvedValue(room(1000, 50));
    const refusal = await refusalOf(() => checkPayout(SIDE, usdc(1500)));
    expect(refusal.details).toMatchObject({ reason: "payout_held", maxAmount: "50" });
    expect(refusal.message).toBe(
      "Only 50 USDC can be paid out to Arbitrum now: Arbitrum's rate limit, shared by every user, lets no more out, and the SODAX vault holds 1000 USDC of it.",
    );
    vi.mocked(payoutRoom).mockResolvedValue(room(1000, 0));
    const none = await refusalOf(() => checkPayout(SIDE, usdc(1500)));
    expect(none.message).toContain("lets no more out, and the SODAX vault holds 1000 USDC of it");
    // The vault alone bounds it: only the vault is named.
    vi.mocked(payoutRoom).mockResolvedValue(room(600));
    expect((await refusalOf(() => checkPayout(SIDE, usdc(700)))).message).toBe(
      "Only 600 USDC can be paid out to Arbitrum now: the SODAX vault holds no more of it.",
    );
  });

  it("says an amount above the bucket's size never fits", async () => {
    vi.mocked(payoutRoom).mockResolvedValue(room(50_000, 100, 30_000));
    const refusal = await refusalOf(() => checkPayout(SIDE, usdc(40_000)));
    expect(refusal.details).toMatchObject({ reason: "rate_limit" });
    expect(refusal.details.refillSec).toBeUndefined();
    expect(refusal.explain).toContain("never fits");
  });

  it("passes any amount of the vault token itself, which the vault bounds none of", async () => {
    const unbounded = { held: null, rateLimit: null, available: null };
    vi.mocked(payoutRoom).mockResolvedValue(unbounded);
    await expect(checkPayout(SIDE, usdc(10 ** 9))).resolves.toEqual(unbounded);
  });

  it("offers no amount when the vault holds none", async () => {
    vi.mocked(payoutRoom).mockResolvedValue(room(0));
    const refusal = await refusalOf(() => checkPayout(SIDE, usdc(1)));
    expect(refusal.details).toMatchObject({ reason: "payout_held", maxAmount: "0" });
    expect(refusal.recovery).toBeUndefined();
  });

  it("fails with the room's failed read: never a room of 0", async () => {
    vi.mocked(payoutRoom).mockRejectedValue(new Error("rpc down"));
    await expect(checkPayout(SIDE, usdc(1))).rejects.toThrow("rpc down");
  });
});

describe("the wallet", () => {
  it("refuses an amount above its balance", async () => {
    vi.mocked(walletBalance).mockResolvedValue(usdc(3));
    await expect(checkBalance(SIDE, ADDRESS, usdc(3))).resolves.toBe(usdc(3));
    const refusal = await refusalOf(() => checkBalance(SIDE, ADDRESS, usdc(4)));
    expect(refusal).toMatchObject({ code: "AMOUNT_TOO_LARGE", details: { reason: "balance", maxAmount: "3" } });
    expect(walletBalance).toHaveBeenCalledWith(ARBITRUM, ADDRESS, ARB_USDC);
  });

  it("gives all it holds where no amount is asked, refusing none", async () => {
    vi.mocked(walletBalance).mockResolvedValue(usdc(3));
    await expect(checkBalance(SIDE, ADDRESS, undefined)).resolves.toBe(usdc(3));
    vi.mocked(walletBalance).mockResolvedValue(null);
    const refusal = await refusalOf(() => checkBalance(SIDE, ADDRESS, undefined));
    expect(refusal).toMatchObject({ message: "The wallet holds no USDC on Arbitrum.", details: { reason: "balance" } });
  });

  it("is CHAIN_UNAVAILABLE on a failed balance read", async () => {
    vi.mocked(walletBalance).mockRejectedValue(new Error("rpc down"));
    await expect(checkBalance(SIDE, ADDRESS, usdc(1))).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE" });
  });

  it("reads what is supplied and owed in the chain token's units, rounded down", () => {
    const position = summary({ rows: [row({ supplied: units(1000) + 5n, borrowed: units(400) + 999_999_999_999n })] });
    expect(positionAmount(position, USDC_RESERVE, SIDE, "supplied")).toBe(usdc(1000));
    expect(positionAmount(position, USDC_RESERVE, SIDE, "borrowed")).toBe(usdc(400));
    expect(positionAmount(summary({ rows: [] }), USDC_RESERVE, SIDE, "supplied")).toBe(0n);
  });

  it.each([
    ["withdraw", 0, "nothing_supplied"],
    ["withdraw", 10, "over_supplied"],
    ["repay", 0, "no_debt"],
    ["repay", 10, "over_debt"],
  ] as const)("refuses a %s with %d there as %s", async (action, there, reason) => {
    const refusal = await refusalOf(() => checkWithin(action, SIDE, usdc(11), usdc(there)));
    expect(refusal).toMatchObject({ code: "AMOUNT_TOO_LARGE", details: { reason, maxAmount: String(there) } });
    // Where the address's other positions are found.
    expect(refusal.explain).toContain("sodax_mm_position without a chain");
    if (there > 0) expect(() => checkWithin(action, SIDE, usdc(there), usdc(there))).not.toThrow();
  });

  it('refuses a "max" of nothing', () => {
    expect(() => checkWithin("repay", SIDE, 0n, 0n)).toThrow(expect.objectContaining({ code: "AMOUNT_TOO_LARGE" }));
  });
});

describe("withinAll", () => {
  const within = (action: "withdraw" | "repay", most: number) => () => checkWithin(action, SIDE, usdc(10), usdc(most));

  it("throws the refusal offering least, after every other check ran", async () => {
    const after = vi.fn();
    await expect(withinAll([within("withdraw", 5), within("repay", 3), after])).rejects.toMatchObject({
      code: "AMOUNT_TOO_LARGE",
      details: { reason: "over_debt", maxAmount: "3" },
    });
    expect(after).toHaveBeenCalled();
  });

  it("keeps the first of two equal offers", async () => {
    await expect(withinAll([within("withdraw", 5), within("repay", 5)])).rejects.toMatchObject({
      details: { reason: "over_supplied", maxAmount: "5" },
    });
  });

  it.each([
    ["a zero offer", within("withdraw", 0), "nothing_supplied"],
    [
      "a refusal that isn't about the amount",
      () => {
        throw new ActionError("RESTRICTED_TOKEN", "x", { details: { reason: "frozen" } });
      },
      "frozen",
    ],
  ])("throws %s at once", async (_, refused, reason) => {
    const after = vi.fn();
    await expect(withinAll([within("repay", 3), refused, after])).rejects.toMatchObject({ details: { reason } });
    expect(after).not.toHaveBeenCalled();
  });

  it("gives every result in order when all pass", async () => {
    await expect(withinAll([() => 1, async () => "two", within("repay", 10)])).resolves.toEqual([1, "two", undefined]);
  });
});

describe("the health factor", () => {
  // 1,000 USDC of collateral at 80% and 400 USDC of debt: 2.
  const position = summary();

  it("gives before and after a withdraw that stays above 1", () => {
    const factors = checkHealthFactor(position, USDC_RESERVE, SIDE, { action: "withdraw", amount: usdc(250) });
    expect(factors.before).toBe(2);
    expect(factors.after).toBeCloseTo(1.5, 9);
  });

  it("refuses a withdraw that leaves it under 1, with the largest that passes", async () => {
    const refusal = await refusalOf(() =>
      checkHealthFactor(position, USDC_RESERVE, SIDE, { action: "withdraw", amount: usdc(600) }),
    );
    expect(refusal).toMatchObject({
      code: "AMOUNT_TOO_LARGE",
      details: { reason: "health_factor", maxAmount: "500", healthFactor: { before: 2 } },
    });
    expect((refusal.details.healthFactor as { after: number }).after).toBeCloseTo(0.8, 9);
  });

  it("refuses a borrow that leaves it under 1 the same way", async () => {
    const refusal = await refusalOf(() =>
      checkHealthFactor(position, USDC_RESERVE, SIDE, { action: "borrow", amount: usdc(500) }),
    );
    expect(refusal.details).toMatchObject({ reason: "health_factor", maxAmount: "400" });
  });

  it("checks nothing with no debt, and never refuses a repay", () => {
    const noDebt = summary({ healthFactor: null, debtUsd: 0, rows: [row()] });
    expect(checkHealthFactor(noDebt, USDC_RESERVE, SIDE, { action: "withdraw", amount: usdc(1000) })).toEqual({
      before: null,
      after: null,
    });
    const under = summary({ healthFactor: 0.5, collateralUsd: 250 });
    expect(checkHealthFactor(under, USDC_RESERVE, SIDE, { action: "repay", amount: usdc(100) }).after).toBeCloseTo(
      200 / 300,
      9,
    );
  });

  // 200 of collateral at 80% over 400 of debt: 0.4 before and after, as the USDC isn't part of it.
  it("lets a withdraw of what isn't collateral through a position already under 1", () => {
    const under = summary({
      healthFactor: 0.4,
      collateralUsd: 200,
      rows: [row({ usedAsCollateral: false, borrowed: units(400), borrowedUsd: 400 })],
    });
    expect(checkHealthFactor(under, USDC_RESERVE, SIDE, { action: "withdraw", amount: usdc(100) })).toEqual({
      before: 0.4,
      after: 0.4,
    });
    // The pool's own figure rounds apart from the maths here: still nothing lowered.
    const rounded = { ...under, healthFactor: 0.4001 };
    expect(() =>
      checkHealthFactor(rounded, USDC_RESERVE, SIDE, { action: "withdraw", amount: usdc(100) }),
    ).not.toThrow();
  });

  it("still refuses a withdraw of collateral from a position already under 1", async () => {
    const under = summary({ healthFactor: 0.5, collateralUsd: 250 });
    const refusal = await refusalOf(() =>
      checkHealthFactor(under, USDC_RESERVE, SIDE, { action: "withdraw", amount: usdc(10) }),
    );
    expect(refusal.details).toMatchObject({ reason: "health_factor", maxAmount: "0" });
  });

  it("refuses a borrow above what the collateral lets the position borrow", async () => {
    expect(() => checkBorrowPower(position, USDC_RESERVE, SIDE, usdc(350))).not.toThrow();
    const refusal = await refusalOf(() => checkBorrowPower(position, USDC_RESERVE, SIDE, usdc(351)));
    expect(refusal).toMatchObject({ code: "AMOUNT_TOO_LARGE", details: { reason: "borrow_power", maxAmount: "350" } });
    const none = await refusalOf(() =>
      checkBorrowPower(summary({ availableToBorrowUsd: 0 }), USDC_RESERVE, SIDE, usdc(1)),
    );
    expect(none.details).toMatchObject({ reason: "borrow_power", maxAmount: "0" });
    // What adds collateral, and where the address's other positions are.
    expect(none.explain).toContain("sodax_mm_supply_prepare adds some");
    expect(none.explain).toContain("sodax_mm_position without a chain");
  });

  it("refuses with no amount offered where a price near zero gives none, not as an error of this server", async () => {
    const dust = reserve({ priceUsd: 5e-324 });
    const power = await refusalOf(() => checkBorrowPower(summary(), dust, SIDE, 10n ** 400n));
    expect(power).toMatchObject({ code: "AMOUNT_TOO_LARGE", details: { reason: "borrow_power", field: "amount" } });
    expect(power.details).not.toHaveProperty("maxAmount");
    // So many tokens that even at that price the debt passes the collateral.
    const health = await refusalOf(() =>
      checkHealthFactor(summary(), dust, SIDE, { action: "borrow", amount: 10n ** 333n }),
    );
    expect(health).toMatchObject({ code: "AMOUNT_TOO_LARGE", details: { reason: "health_factor", field: "amount" } });
    expect(health.details).not.toHaveProperty("maxAmount");
    expect(health.recovery).toEqual({ kind: "ask", fields: [expect.objectContaining({ name: "amount" })] });
  });

  it("refuses a borrow the wallet's e-mode category doesn't lend, whatever the amount", async () => {
    const eMode = {
      categoryId: 1,
      label: "ETH Staking",
      ltvBps: 9000,
      liquidationThresholdBps: 9300,
      collateral: true,
    };
    const inCategory = summary({ eModeCategoryId: 1 });
    const lent = reserve({ eModes: [{ ...eMode, borrowable: true }] });
    expect(() => checkBorrowPower(inCategory, lent, SIDE, usdc(1))).not.toThrow();
    for (const barred of [reserve({ eModes: [{ ...eMode, borrowable: false }] }), reserve()]) {
      const refusal = await refusalOf(() => checkBorrowPower(inCategory, barred, SIDE, usdc(1)));
      expect(refusal).toMatchObject({ code: "RESTRICTED_TOKEN", details: { reason: "borrowing_off" } });
      expect(mostOut(inCategory, barred, "borrow")).toBe(0n);
    }
    expect(mostOut(inCategory, reserve(), "withdraw")).toBe(units(500));
  });
});

// 1,000 USDC supplied at 80% over 400 borrowed, 350 USD left to borrow: `summary()`'s position.
describe("the most a withdraw or a borrow can be", () => {
  it("is the demo's figures: (1,000 × 0.8 − 400) ÷ 0.8 to withdraw, the collateral's 350 to borrow", () => {
    expect(mostOut(summary(), USDC_RESERVE, "withdraw")).toBe(units(500));
    expect(mostOut(summary(), USDC_RESERVE, "borrow")).toBe(units(350));
  });

  it("is bounded by the pool: liquidity, a borrow's cap", () => {
    expect(mostOut(summary(), reserve({ availableLiquidity: units(40) }), "withdraw")).toBe(units(40));
    const capped = reserve({ borrowCap: units(100_020), totalBorrowed: units(100_000), borrowApyPercent: 0 });
    expect(mostOut(summary(), capped, "borrow")).toBe(units(20));
    // With interest, what the total earns until a late build runs is left out.
    expect(mostOut(summary(), { ...capped, borrowApyPercent: 6.5 }, "borrow")).toBeLessThan(units(20));
  });

  it("is 0 where the reserve's state stops the action, and null where there is no price to work it out", () => {
    expect(mostOut(summary(), reserve({ paused: true }), "withdraw")).toBe(0n);
    expect(mostOut(summary(), reserve({ frozen: true }), "borrow")).toBe(0n);
    expect(mostOut(summary(), reserve({ frozen: true }), "withdraw")).toBe(units(500));
    expect(mostOut(summary(), reserve({ priceUsd: null }), "borrow")).toBeNull();
  });

  it("leaves the health factor at a floor asked for, never one under the guards' own", () => {
    // (1,000 × 0.8 − 1.6 × 400) ÷ 0.8 and 800 ÷ 1.6 − 400; a floor of 1.6 leaves room the LTV bound doesn't.
    expect(mostOut(summary(), USDC_RESERVE, "withdraw", 1.6)).toBe(units(200));
    expect(mostOut(summary(), USDC_RESERVE, "borrow", 1.6)).toBe(units(100));
    expect(mostOut(summary(), USDC_RESERVE, "withdraw", 0.5)).toBe(units(500));
  });
});
