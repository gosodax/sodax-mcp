import { beforeEach, describe, expect, it, vi } from "vitest";
import { mmUserSummary, userHubWallet } from "../sodax.js";
import {
  ARBITRUM,
  ETH_RESERVE,
  ETH_VAULT,
  HUB_WALLET,
  RESERVES,
  USDC_RESERVE,
  USDC_VAULT,
  reserve,
  row,
  summary,
  units,
} from "./__fixtures__/reads.js";
import {
  collateralDropToLiquidation,
  healthFactorAfter,
  largestSafe,
  positionOf,
  positionsOf,
  shownRows,
} from "./position.js";

vi.mock("../sodax.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../sodax.js")>()),
  userHubWallet: vi.fn(),
  mmUserSummary: vi.fn(),
}));

const actual = await vi.importActual<typeof import("../sodax.js")>("../sodax.js");
await actual.initSodax();

const USER = "0x1234567890123456789012345678901234567890";
const EMPTY = summary({
  healthFactor: null,
  collateralUsd: 0,
  debtUsd: 0,
  availableToBorrowUsd: 0,
  liquidationThreshold: 0,
  loanToValue: 0,
  rows: [],
});
const SUPPLY_ONLY = summary({ healthFactor: null, debtUsd: 0, availableToBorrowUsd: 750, rows: [row()] });

beforeEach(() => {
  vi.mocked(userHubWallet).mockReset().mockResolvedValue(HUB_WALLET);
  vi.mocked(mmUserSummary).mockReset().mockResolvedValue(summary());
});

describe("a position", () => {
  it("is read from the hub wallet of the chain and address given", async () => {
    const position = await positionOf("arbitrum", USER);
    expect(userHubWallet).toHaveBeenCalledWith(ARBITRUM, USER);
    expect(mmUserSummary).toHaveBeenCalledWith(HUB_WALLET);
    expect(position).toMatchObject({ chain: { key: ARBITRUM, name: "Arbitrum" }, address: USER });
    expect(position.summary.healthFactor).toBe(2);
  });

  it("is empty for a wallet that supplied nothing", async () => {
    vi.mocked(mmUserSummary).mockResolvedValue(EMPTY);
    const { summary: read } = await positionOf("arbitrum", USER);
    expect(shownRows(read)).toEqual([]);
    expect(read.healthFactor).toBeNull();
  });

  it("has no health factor with a supply and no debt", async () => {
    vi.mocked(mmUserSummary).mockResolvedValue(SUPPLY_ONLY);
    const { summary: read } = await positionOf("arbitrum", USER);
    expect(read.healthFactor).toBeNull();
    expect(shownRows(read)).toHaveLength(1);
  });

  it("shows the rows worth a cent or more, and one whose worth isn't known", () => {
    const rows = [
      row({ symbol: "kept" }),
      row({ symbol: "dust", supplied: 5n, suppliedUsd: 0.000001 }),
      row({ symbol: "debt", supplied: 0n, suppliedUsd: 0, borrowed: units(3), borrowedUsd: 3 }),
      row({ symbol: "unpriced", suppliedUsd: null }),
      row({ symbol: "none", supplied: 0n, suppliedUsd: null }),
    ];
    expect(shownRows(summary({ rows })).map(shown => shown.symbol)).toEqual(["kept", "debt", "unpriced"]);
  });

  it("refuses an unknown chain, a bad address and a 64-hex value before any read", async () => {
    await expect(positionOf("atlantis", USER)).rejects.toMatchObject({ code: "UNSUPPORTED_CHAIN" });
    await expect(positionOf("arbitrum", "nope")).rejects.toMatchObject({ code: "INVALID_ADDRESS" });
    await expect(positionOf("arbitrum", `0x${"ab".repeat(32)}`)).rejects.toMatchObject({ code: "SECRET_REJECTED" });
    expect(userHubWallet).not.toHaveBeenCalled();
  });

  it("says which read failed, never an empty position", async () => {
    vi.mocked(mmUserSummary).mockRejectedValue(new Error("rpc down"));
    await expect(positionOf("arbitrum", USER)).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE" });
    vi.mocked(userHubWallet).mockRejectedValue(new Error("rpc down"));
    await expect(positionOf("arbitrum", USER)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
  });
});

describe("every position of an address", () => {
  it("is read on each chain the address is one on, keeping those that hold something", async () => {
    const OTHER = `0x${"b".repeat(40)}`;
    vi.mocked(userHubWallet).mockImplementation(async chainKey => (chainKey === ARBITRUM ? HUB_WALLET : OTHER));
    vi.mocked(mmUserSummary).mockImplementation(async wallet => (wallet === HUB_WALLET ? summary() : EMPTY));
    const { positions, unread } = await positionsOf(USER);
    expect(positions.map(({ chain }) => chain.key)).toEqual([ARBITRUM]);
    expect(unread).toEqual([]);
    const read = vi.mocked(userHubWallet).mock.calls.map(([chainKey]) => chainKey);
    expect(read).toContain("sonic");
    expect(read).not.toContain("solana");
  });

  it("reads a NEAR account on NEAR alone", async () => {
    await positionsOf("alice.near");
    expect(vi.mocked(userHubWallet).mock.calls.map(([chainKey]) => chainKey)).toEqual(["near"]);
  });

  it("names the chains whose read failed, apart from those read", async () => {
    vi.mocked(userHubWallet).mockImplementation(async chainKey => (chainKey === ARBITRUM ? HUB_WALLET : USER));
    vi.mocked(mmUserSummary).mockImplementation(async wallet => {
      if (wallet === HUB_WALLET) throw new Error("rpc down");
      return EMPTY;
    });
    const { positions, unread, chainsRead } = await positionsOf(USER);
    expect(positions).toEqual([]);
    expect(unread.map(({ key }) => key)).toEqual([ARBITRUM]);
    expect(chainsRead.map(({ key }) => key)).not.toContain(ARBITRUM);
    expect(chainsRead.length).toBeGreaterThan(0);
  });

  it("fails as the hub unavailable when no chain could be read, never as no position", async () => {
    vi.mocked(mmUserSummary).mockRejectedValue(new Error("rpc down"));
    await expect(positionsOf(USER)).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE" });
  });

  it("refuses a 64-hex value and an address no chain takes, before any read", async () => {
    await expect(positionsOf(`0x${"ab".repeat(32)}`)).rejects.toMatchObject({ code: "SECRET_REJECTED" });
    await expect(positionsOf("ab".repeat(32))).rejects.toMatchObject({ code: "SECRET_REJECTED" });
    await expect(positionsOf("nope!")).rejects.toMatchObject({ code: "INVALID_ADDRESS" });
    expect(userHubWallet).not.toHaveBeenCalled();
  });
});

describe("how far collateral can fall before liquidation", () => {
  it("is 1 − 1 ÷ the health factor, none with no debt, and nothing at or under 1", () => {
    expect(collateralDropToLiquidation(2)).toBe(50);
    expect(collateralDropToLiquidation(4)).toBe(75);
    // Rounded down: 1 − 1 ÷ 3 is 66.66…%.
    expect(collateralDropToLiquidation(3)).toBe(66.66);
    expect(collateralDropToLiquidation(null)).toBeNull();
    expect(collateralDropToLiquidation(1)).toBe(0);
    expect(collateralDropToLiquidation(0.8)).toBe(0);
  });
});

/** The fixture's reserve by its vault. */
function reserveOf(vault: string) {
  const found = RESERVES.find(candidate => candidate.vault === vault);
  if (!found) throw new Error("no such fixture reserve");
  return found;
}

// 1,000 USDC of collateral at an 80% threshold against 400 USDC of debt: 800 ÷ 400 = 2.
describe("the health factor after an action", () => {
  const factorAfter = (
    action: "supply" | "withdraw" | "borrow" | "repay",
    vault: string,
    amount: bigint,
    from = summary(),
  ) => healthFactorAfter(from, reserveOf(vault), { action, amount });

  it("falls with a borrow: 800 ÷ (400 + 100)", () => {
    expect(factorAfter("borrow", USDC_VAULT, units(100))).toBeCloseTo(1.6, 12);
  });

  it("prices a borrow of another reserve: 0.1 ETH at 2,000 is 200 more debt, 800 ÷ 600", () => {
    expect(factorAfter("borrow", ETH_VAULT, units(1) / 10n)).toBeCloseTo(800 / 600, 12);
  });

  it("falls with a withdraw of collateral: (800 − 250 × 0.8) ÷ 400", () => {
    expect(factorAfter("withdraw", USDC_VAULT, units(250))).toBeCloseTo(1.5, 12);
  });

  it("rises with a repay, and is null once no debt is left", () => {
    expect(factorAfter("repay", USDC_VAULT, units(200))).toBeCloseTo(4, 12);
    expect(factorAfter("repay", USDC_VAULT, units(400))).toBeNull();
    expect(factorAfter("repay", USDC_VAULT, units(500))).toBeNull();
  });

  it("rises with a first supply of a collateral reserve: (800 + 1 × 2,000 × 0.8) ÷ 400", () => {
    expect(factorAfter("supply", ETH_VAULT, units(1))).toBeCloseTo(6, 12);
  });

  it("stays null with no debt, whatever is supplied or withdrawn", () => {
    expect(factorAfter("withdraw", USDC_VAULT, units(999), SUPPLY_ONLY)).toBeNull();
    expect(factorAfter("supply", USDC_VAULT, units(1), EMPTY)).toBeNull();
  });

  it("gives a first borrow its factor: 750 × 0.8 ÷ 100 after 250 of 1,000 is borrowed", () => {
    expect(factorAfter("borrow", USDC_VAULT, units(250), SUPPLY_ONLY)).toBeCloseTo(3.2, 12);
  });

  it("doesn't count a supply the wallet switched off as collateral, or a reserve that is none", () => {
    const off = summary({
      collateralUsd: 500,
      rows: [row({ usedAsCollateral: false }), row({ vault: ETH_VAULT, supplied: units(1) / 4n, suppliedUsd: 500 })],
    });
    // 500 × 0.8 ÷ 400 = 1, before and after.
    expect(factorAfter("withdraw", USDC_VAULT, units(1000), off)).toBeCloseTo(1, 12);
    expect(factorAfter("supply", USDC_VAULT, units(1000), off)).toBeCloseTo(1, 12);
    const none = { ...ETH_RESERVE, collateral: false, ltvBps: 0 };
    expect(healthFactorAfter(summary(), none, { action: "supply", amount: units(1) })).toBe(2);
  });

  it("is zero, not negative, when a withdraw takes more than counts", () => {
    expect(factorAfter("withdraw", USDC_VAULT, units(2000))).toBe(0);
  });

  describe("in an e-mode category", () => {
    const stable = { categoryId: 1, label: "Stablecoins", ltvBps: 9000, liquidationThresholdBps: 9500 };
    const inCategory = reserve({ eModes: [{ ...stable, collateral: true, borrowable: true }] });
    // The summary's own threshold is the category's: 1,000 × 0.95 ÷ 400 = 2.375.
    const entered = summary({ eModeCategoryId: 1, liquidationThreshold: 0.95, healthFactor: 2.375 });

    it("weighs a withdraw at the category's threshold: (950 − 200 × 0.95) ÷ 400", () => {
      const factor = healthFactorAfter(entered, inCategory, { action: "withdraw", amount: units(200) });
      expect(factor).toBeCloseTo(1.9, 12);
    });

    it("weighs a reserve outside the wallet's category at its own: (950 + 2,000 × 0.8) ÷ 400", () => {
      const factor = healthFactorAfter(entered, ETH_RESERVE, { action: "supply", amount: units(1) });
      expect(factor).toBeCloseTo(6.375, 12);
    });

    it("weighs a reserve the category only lends at its own threshold: (950 − 200 × 0.8) ÷ 400", () => {
      const borrowOnly = reserve({ eModes: [{ ...stable, collateral: false, borrowable: true }] });
      const factor = healthFactorAfter(entered, borrowOnly, { action: "withdraw", amount: units(200) });
      expect(factor).toBeCloseTo(1.975, 12);
    });

    it("uses the reserve's own threshold for a wallet in no category: (800 − 200 × 0.8) ÷ 400", () => {
      const factor = healthFactorAfter(summary(), inCategory, { action: "withdraw", amount: units(200) });
      expect(factor).toBeCloseTo(1.6, 12);
    });

    it("counts a first supply the category takes as collateral though the reserve alone doesn't", () => {
      const eth = {
        ...ETH_RESERVE,
        collateral: false,
        ltvBps: 0,
        eModes: [{ ...stable, collateral: true, borrowable: false }],
      };
      // (950 + 2,000 × 0.95) ÷ 400
      const factor = healthFactorAfter(entered, eth, { action: "supply", amount: units(1) });
      expect(factor).toBeCloseTo(7.125, 12);
    });
  });

  it("refuses to guess where the pool gives no price for what changes it", () => {
    const unpriced = reserve({ priceUsd: null });
    expect(() => healthFactorAfter(summary(), unpriced, { action: "borrow", amount: 1n })).toThrow(
      expect.objectContaining({ code: "UPSTREAM_UNAVAILABLE" }),
    );
  });

  it("needs no price for a withdraw with no debt: no health factor either way", () => {
    const debtFree = summary({ healthFactor: null, debtUsd: 0, rows: [row()] });
    const unpriced = reserve({ priceUsd: null });
    expect(healthFactorAfter(debtFree, unpriced, { action: "withdraw", amount: units(1000) })).toBeNull();
  });
});

describe("the largest safe amount", () => {
  const most = (action: "withdraw" | "borrow", vault: string, floor = 1, from = summary()): bigint => {
    const amount = largestSafe(from, reserveOf(vault), action, floor);
    if (amount === null) throw new Error("no finite amount");
    return amount;
  };

  it("is none for a borrow at a price near zero, and what is supplied for a withdraw", () => {
    const dust = reserve({ priceUsd: 5e-324 });
    expect(largestSafe(summary(), dust, "borrow", 1)).toBeNull();
    expect(largestSafe(summary(), dust, "withdraw", 1)).toBe(units(1000));
  });

  it("never offers an amount its own check refuses, however far over float maths land", () => {
    for (const collateralUsd of [1e3, 1e9, 1e12, 1e15, 3.3e17]) {
      for (const floor of [1, 1.05, 1.5, 2.7]) {
        const from = summary({ collateralUsd, debtUsd: collateralUsd * 0.31, rows: [row()] });
        for (const [action, of] of [
          ["borrow", ETH_RESERVE],
          ["borrow", USDC_RESERVE],
          ["withdraw", USDC_RESERVE],
        ] as const) {
          const amount = largestSafe(from, of, action, floor);
          if (amount === null || amount === 0n) continue;
          const factor = healthFactorAfter(from, of, { action, amount });
          expect(factor === null || factor >= floor, `${action} ${of.symbol} ${collateralUsd} at ${floor}`).toBe(true);
        }
      }
    }
  });

  it("of a borrow leaves the factor at the floor: 800 ÷ 1 − 400", () => {
    expect(most("borrow", USDC_VAULT)).toBe(units(400));
    expect(healthFactorAfter(summary(), USDC_RESERVE, { action: "borrow", amount: units(400) })).toBe(1);
  });

  it("of a borrow at a higher floor: 800 ÷ 1.5 − 400 = 133.33333333", () => {
    const amount = most("borrow", USDC_VAULT, 1.5);
    expect(amount).toBe(13_333_333_333n * 10n ** 10n);
    const factor = healthFactorAfter(summary(), USDC_RESERVE, { action: "borrow", amount });
    expect(factor).toBeGreaterThanOrEqual(1.5);
  });

  it("of a borrow in another reserve is priced: 400 ÷ 2,000 ETH", () => {
    expect(most("borrow", ETH_VAULT)).toBe(units(1) / 5n);
  });

  it("of a withdraw: (800 − 400) ÷ 0.8 = 500 of the 1,000 supplied", () => {
    expect(most("withdraw", USDC_VAULT)).toBe(units(500));
  });

  it("of a withdraw is everything supplied with no debt, or where the supply doesn't count", () => {
    const supplyOnly = summary({ healthFactor: null, debtUsd: 0, rows: [row()] });
    expect(most("withdraw", USDC_VAULT, 1, supplyOnly)).toBe(units(1000));
    const off = summary({ rows: [row({ usedAsCollateral: false })] });
    expect(most("withdraw", USDC_VAULT, 1, off)).toBe(units(1000));
    expect(most("withdraw", ETH_VAULT)).toBe(0n);
  });

  it("is zero for a position already at or under the floor", () => {
    const tight = summary({ debtUsd: 800, healthFactor: 1 });
    expect(most("borrow", USDC_VAULT, 1, tight)).toBe(0n);
    expect(most("withdraw", USDC_VAULT, 1, tight)).toBe(0n);
    expect(most("borrow", USDC_VAULT, 1.5)).toBeGreaterThan(0n);
    expect(most("borrow", USDC_VAULT, 2)).toBe(0n);
  });

  it("never leaves the factor under the floor, at awkward figures", () => {
    const from = summary({ collateralUsd: 1234.567891, liquidationThreshold: 0.8, debtUsd: 333.333333 });
    for (const floor of [1, 1.1, 1.5]) {
      for (const action of ["borrow", "withdraw"] as const) {
        const amount = most(action, USDC_VAULT, floor, from);
        expect(amount).toBeGreaterThan(0n);
        const factor = healthFactorAfter(from, USDC_RESERVE, { action, amount });
        expect(factor).toBeGreaterThanOrEqual(floor);
        // And it is the largest: a ten-thousandth of a token more goes under.
        const more = healthFactorAfter(from, USDC_RESERVE, { action, amount: amount + units(1) / 10_000n });
        expect(more).toBeLessThan(floor);
      }
    }
  });
});
