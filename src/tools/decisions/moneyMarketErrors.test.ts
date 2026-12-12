/**
 * What follows each money market refusal, built by its real throw site: a next action an agent can take as written,
 * and the sentence that says which limit it was.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ARBITRUM,
  BASE,
  USDC_RESERVE,
  packagedToken,
  reserve,
  summary,
  units,
} from "../../services/moneyMarket/__fixtures__/reads.js";
import {
  type ChainSide,
  checkBalance,
  checkBorrowPower,
  checkHealthFactor,
  checkPayout,
  checkReserve,
  checkSupplyRoom,
  checkWithin,
} from "../../services/moneyMarket/guards.js";
import {
  prepareBorrow,
  prepareSupply,
  prepareWithdraw,
  simulationUnserved,
} from "../../services/moneyMarket/prepare.js";
import { payoutRoom, reserveFor, supplyRoom } from "../../services/moneyMarket/reserves.js";
import { ActionError } from "../../services/shared/errors.js";
import { ask as askFor } from "../../services/shared/recovery.js";
import { toChain } from "../../services/shared/resolver.js";
import { initSodax, walletBalance } from "../../services/sodax.js";
import { TOOL_ARGS, contractBreaks } from "../__fixtures__/nextActionChecks.js";
import { decideError } from "../__fixtures__/toolInputs.js";
import type { ActionToolName, AskUser, Decision } from "../nextAction.js";

vi.mock("../../services/sodax.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../../services/sodax.js")>()),
  walletBalance: vi.fn(),
}));
vi.mock("../../services/moneyMarket/reserves.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../../services/moneyMarket/reserves.js")>()),
  reserveFor: vi.fn(),
  supplyRoom: vi.fn(),
  payoutRoom: vi.fn(),
}));

const SUPPLY = "sodax_mm_supply_prepare";
const REPAY = "sodax_mm_repay_prepare";
const WITHDRAW = "sodax_mm_withdraw_prepare";
const BORROW = "sodax_mm_borrow_prepare";

const ARB_USDC = packagedToken(ARBITRUM, "USDC");
const SIDE: ChainSide = { chain: toChain(ARBITRUM), token: ARB_USDC };
const ADDRESS = `0x${"1".repeat(40)}`;
const usdc = (tokens: number) => units(tokens, 6);
const room = (held: number, available = held) => ({
  held: usdc(held),
  rateLimit: { available: usdc(available), max: usdc(30_000), ratePerSecond: usdc(1) },
  available: usdc(Math.min(held, available)),
});

/** The refusal `run` makes, and the decision the tool that made it returns. */
async function refused(tool: ActionToolName, run: () => unknown): Promise<{ error: ActionError; decision: Decision }> {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof ActionError)) throw error;
    const decision = decideError(error, { tool, args: TOOL_ARGS[tool] });
    expect(contractBreaks(decision)).toEqual([]);
    return { error, decision };
  }
  throw new Error("not refused");
}

const ask = ({ nextAction }: Decision): AskUser => {
  if (nextAction.type !== "ask_user") throw new Error(`a ${nextAction.type}, not a question`);
  return nextAction;
};
/** What each option of a pick sets, beyond the failed call's own arguments. */
const offered = (decision: Decision, tool: ActionToolName) =>
  (ask(decision).options ?? []).map(({ label, call }) => {
    expect(call.tool).toBe(tool);
    const set = Object.entries(call.args).filter(([name, value]) => TOOL_ARGS[tool][name] !== value);
    return [label, Object.fromEntries(set)];
  });

beforeAll(() => initSodax());

beforeEach(() => {
  vi.mocked(walletBalance).mockReset();
  vi.mocked(reserveFor).mockReset().mockResolvedValue(USDC_RESERVE);
  vi.mocked(supplyRoom).mockReset().mockResolvedValue({ supported: true, room: null });
  vi.mocked(payoutRoom).mockReset().mockResolvedValue(room(5000));
});

describe("an amount above a limit offers the amount that fits", () => {
  // 1,000 USDC of collateral at 80% and 400 USDC of debt: a health factor of 2.
  const position = summary();
  // No interest: the figures offered are the rooms now.
  const capped = reserve({ supplyCap: units(300_100), totalSupplied: units(300_000), supplyApyPercent: 0 });
  const lent = reserve({ availableLiquidity: units(10) });

  it.each<[string, ActionToolName, () => unknown, string]>([
    ["supply_cap", SUPPLY, () => checkReserve(capped, "supply", usdc(101), SIDE), "100"],
    [
      "borrow_cap",
      BORROW,
      () => checkReserve(reserve({ borrowCap: units(100_050), borrowApyPercent: 0 }), "borrow", usdc(60), SIDE),
      "50",
    ],
    ["liquidity", WITHDRAW, () => checkReserve(lent, "withdraw", usdc(11), SIDE), "10"],
    [
      "vault_room",
      SUPPLY,
      () => {
        vi.mocked(supplyRoom).mockResolvedValue({ supported: true, room: usdc(25) });
        return checkSupplyRoom(SIDE, usdc(26));
      },
      "25",
    ],
    [
      "balance",
      REPAY,
      () => {
        vi.mocked(walletBalance).mockResolvedValue(usdc(3));
        return checkBalance(SIDE, ADDRESS, usdc(4));
      },
      "3",
    ],
    ["over_supplied", WITHDRAW, () => checkWithin("withdraw", SIDE, usdc(11), usdc(10)), "10"],
    ["over_debt", REPAY, () => checkWithin("repay", SIDE, usdc(11), usdc(10)), "10"],
    ["borrow_power", BORROW, () => checkBorrowPower(position, USDC_RESERVE, SIDE, usdc(351)), "350"],
    [
      "health_factor",
      WITHDRAW,
      () => checkHealthFactor(position, USDC_RESERVE, SIDE, { action: "withdraw", amount: usdc(600) }),
      "500",
    ],
  ])("%s", async (reason, tool, run, most) => {
    const { error, decision } = await refused(tool, run);
    expect(error).toMatchObject({ code: "AMOUNT_TOO_LARGE", details: { reason, maxAmount: most } });
    expect(ask(decision).question).toBe(`Do you want ${most} USDC instead?`);
    expect(offered(decision, tool)).toEqual([[`${most} USDC`, { amount: most }]]);
    expect(decision.nextStep).toContain(`${most} USDC`);
  });

  it("says a health factor under 1 is why, with the largest safe amount", async () => {
    const { decision } = await refused(BORROW, () =>
      checkHealthFactor(position, USDC_RESERVE, SIDE, { action: "borrow", amount: usdc(500) }),
    );
    expect(decision.nextStep).toContain(
      "health factor under 1, where it is liquidated: at most 400 USDC can be borrowed",
    );
    expect(decision.nextStep).toContain("Repaying debt or supplying more collateral first raises it");
  });

  it.each<[string, ActionToolName, () => unknown]>([
    ["nothing_supplied", WITHDRAW, () => checkWithin("withdraw", SIDE, usdc(1), 0n)],
    ["no_debt", REPAY, () => checkWithin("repay", SIDE, usdc(1), 0n)],
  ])("ends on %s, saying whose position it is", async (reason, tool, run) => {
    const { error, decision } = await refused(tool, run);
    expect(error.details).toMatchObject({ reason, maxAmount: "0" });
    expect(decision).toMatchObject({ terminal: true, nextAction: { type: "done" } });
    expect(decision.nextStep).toContain("A position belongs to a chain and an address");
  });
});

describe("a payout the chain can't make now", () => {
  it("offers what this chain can pay, and says where the others are listed", async () => {
    vi.mocked(payoutRoom).mockResolvedValue(room(600));
    const { error, decision } = await refused(BORROW, () => checkPayout(SIDE, usdc(700)));
    expect(error.details).toMatchObject({ reason: "payout_held", maxAmount: "600" });
    expect(offered(decision, BORROW)).toEqual([["600 USDC", { amount: "600" }]]);
    expect(decision.nextStep).toContain("sodax_mm_markets with this token and no chain shows what each chain can pay");
  });

  it("says when a rate limit refills, and offers what it lets out now", async () => {
    vi.mocked(payoutRoom).mockResolvedValue(room(5000, 100));
    const { error, decision } = await refused(WITHDRAW, () => checkPayout(SIDE, usdc(160)));
    expect(error.details).toMatchObject({ reason: "rate_limit", refillSec: 60 });
    expect(decision.nextStep).toContain("rate limit, shared by every user, lets 100 USDC out now");
    expect(decision.nextStep).toContain("It refills: the amount fits in about 1 minutes");
    expect(offered(decision, WITHDRAW)).toEqual([["100 USDC", { amount: "100" }]]);
  });

  it("offers the payout chains that list the token for one nothing is paid out to", async () => {
    const { error, decision } = await refused(WITHDRAW, () =>
      prepareWithdraw({ chain: "arbitrum", token: "BTC", amount: "1", address: ADDRESS, toChain: "bitcoin" }),
    );
    expect(error).toMatchObject({ code: "UNSUPPORTED_CHAIN", details: { field: "toChain" } });
    const options = offered(decision, WITHDRAW);
    // The BTC reserve has a token on LightLink and on Sonic, none on Optimism; Stacks lists one, and pays out nothing.
    expect(options).toContainEqual(["LightLink", { toChain: "lightlink" }]);
    expect(options).toContainEqual(["Sonic", { toChain: "sonic" }]);
    expect(options).not.toContainEqual(["Optimism", { toChain: "0xa.optimism" }]);
    expect(options.map(([, set]) => (set as { toChain: string }).toChain)).not.toContain("stacks");
    // Never the chain the position is on: that would name another position.
    for (const [, set] of options) expect(Object.keys(set as object)).toEqual(["toChain"]);
  });
});

describe("a reserve that is closed", () => {
  it.each([
    ["inactive", { active: false }, "supply", SUPPLY, "retired"],
    ["paused", { paused: true }, "borrow", BORROW, "paused"],
    ["frozen", { frozen: true }, "supply", SUPPLY, "frozen"],
    ["borrowing_off", { borrowingEnabled: false }, "borrow", BORROW, "switched off"],
  ] as const)("says it is %s and where the open ones are listed", async (reason, over, action, tool, word) => {
    const { error, decision } = await refused(tool, () => checkReserve(reserve(over), action, usdc(1), SIDE));
    expect(error).toMatchObject({ code: "RESTRICTED_TOKEN", details: { reason } });
    expect(decision.nextStep).toContain(word);
    expect(decision.nextStep).toContain(`sodax_mm_markets with action: "${action}" lists the reserves open`);
    expect(ask(decision).answer).toMatchObject({ fields: [{ name: "token" }], call: { tool } });
  });

  it("points a withdraw or a repay at no other reserve: it has only its own", async () => {
    const { decision } = await refused(REPAY, () => checkReserve(reserve({ paused: true }), "repay", usdc(1), SIDE));
    expect(decision.nextStep).not.toContain("sodax_mm_markets");
  });

  it("says a chain's token isn't taken by the vault, and where each chain's is shown", async () => {
    vi.mocked(supplyRoom).mockResolvedValue({ supported: false, room: 0n });
    const { error, decision } = await refused(SUPPLY, () => checkSupplyRoom(SIDE, usdc(1)));
    expect(error.details).toMatchObject({ reason: "vault_unsupported" });
    expect(decision.nextStep).toContain("takes no USDC from Arbitrum now");
    expect(decision.nextStep).toContain("sodax_mm_markets with this token and no chain");
    expect(ask(decision).answer?.fields.map(({ name }) => name)).toEqual(["chain", "token"]);
  });
});

describe("an amount to ask for", () => {
  it("is named by what the action does with it, not as one the user sends", async () => {
    const { error, decision } = await refused(BORROW, () =>
      prepareBorrow({ chain: "arbitrum", token: "USDC", amount: "max", address: ADDRESS }),
    );
    expect(error.code).toBe("INVALID_AMOUNT");
    expect(ask(decision).question).toBe("What is the amount to borrow, in token units?");
    for (const [tool, verb] of [
      [SUPPLY, "supply"],
      [WITHDRAW, "withdraw"],
      [REPAY, "repay"],
    ] as const) {
      const invalid = new ActionError("INVALID_AMOUNT", "That isn't an amount.", {
        details: { field: "amount" },
        recovery: askFor("amount"),
      });
      const asked = decideError(invalid, { tool, args: TOOL_ARGS[tool] });
      expect(contractBreaks(asked)).toEqual([]);
      expect(ask(asked).question).toBe(`What is the amount to ${verb}, in token units?`);
    }
  });
});

describe("a token or a chain that isn't the money market's", () => {
  it("sends an unknown token to the lookup, for the money market's list", async () => {
    const { error, decision } = await refused(SUPPLY, () =>
      prepareSupply({ chain: "arbitrum", token: "NOPE", amount: "1", address: ADDRESS }),
    );
    expect(error.code).toBe("UNKNOWN_TOKEN");
    expect(decision.nextStep).toContain("sodax_resolve_token with for: moneyMarket lists the candidates");
  });

  it("offers the chains a supply starts from for one it doesn't", async () => {
    const { error, decision } = await refused(SUPPLY, () =>
      prepareSupply({ chain: "bitcoin", token: "BTC", amount: "1", address: ADDRESS }),
    );
    expect(error).toMatchObject({ code: "UNSUPPORTED_SOURCE", details: { field: "chain" } });
    expect(offered(decision, SUPPLY)).toContainEqual(["Base", { chain: BASE }]);
    expect(decision.nextStep).toContain("A supply can start only from");
  });

  it("offers the money market's chains for a name that is none", async () => {
    const { error, decision } = await refused(SUPPLY, () =>
      prepareSupply({ chain: "atlantis", token: "USDC", amount: "1", address: ADDRESS }),
    );
    expect(error.code).toBe("UNSUPPORTED_CHAIN");
    expect(offered(decision, SUPPLY).length).toBeGreaterThan(1);
  });
});

describe("a simulation the hub refused", () => {
  it("is the money market's own code, and ends the calls with no guessed reason", () => {
    const error = new ActionError("MONEY_MARKET_REJECTED", "The SODAX hub refused this supply when it was simulated.", {
      explain: "The simulation gives no reason, and none of the checks made before it found one.",
      details: { reason: "hub_refused" },
    });
    const decision = decideError(error, { tool: SUPPLY, args: TOOL_ARGS[SUPPLY] });
    expect(contractBreaks(decision)).toEqual([]);
    expect(decision).toMatchObject({ terminal: true, nextAction: { type: "done" } });
    expect(decision.outcome).toBeUndefined();
    expect(decision.nextStep).toContain("The simulation gives no reason");
  });

  // A Sonic RPC that doesn't serve eth_simulateV1 is the operator's to fix: retrying doesn't change it.
  it("ends the calls, never retried, where this server's Sonic RPC can't run it", () => {
    const error = simulationUnserved("supply");
    const decision = decideError(error, { tool: SUPPLY, args: TOOL_ARGS[SUPPLY] });
    expect(contractBreaks(decision)).toEqual([]);
    expect(decision).toMatchObject({ terminal: true, nextAction: { type: "done" } });
    expect(decision.nextStep).toContain("Its operator has to point it at an RPC that does");
    expect(decision.nextStep).not.toMatch(/call .* again/i);
  });
});
