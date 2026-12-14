import { describe, expect, it } from "vitest";
import { ActionError } from "../errors.js";
import { checkMarket, suggestAmount } from "./pricing.js";

const TOKEN = { decimals: 18, symbol: "lsodaWEETH" };
const TOO_LOW = new ActionError("AMOUNT_TOO_LOW", "The amount is too small for the swap service to quote.");
// 1e-6 of the token worth $0.001: the usual least ($1.5) is 0.0015.
const AMOUNT = 10n ** 12n;

describe("suggestAmount", () => {
  it("never offers more than is held: all of it, when that is enough", () => {
    // At $0.0007 the least is about 0.0021428, rounded up to 0.00215: more than the 0.002145 held.
    const error = suggestAmount(TOO_LOW, TOKEN, AMOUNT, 0.0007, { verb: "withdraw", held: 2_145_000_000_000_000n });
    expect(error.details).toMatchObject({ suggestedAmount: "0.002145" });
  });

  it("ends when all that is held is worth less than the usual least", () => {
    const error = suggestAmount(TOO_LOW, TOKEN, AMOUNT, 0.001, { verb: "withdraw", held: 1_000n });
    expect(error.recovery).toBeUndefined();
    expect(error.details).toMatchObject({ held: "0.000000000000001" });
    expect(error.explain).toContain("too little to withdraw on its own");
  });

  // Any larger amount is refused as more than held, offering only "max": an ask for another would loop. Without a
  // price nothing says it is worth too little, so the same call is tried again until a price reads.
  it("retries all that is held when it has no USD price", () => {
    const error = suggestAmount(TOO_LOW, TOKEN, AMOUNT, null, { verb: "withdraw", held: AMOUNT });
    expect(error).toMatchObject({ code: "AMOUNT_TOO_LOW", retryable: true, recovery: { kind: "retry" } });
    expect(error.details).toMatchObject({ held: "0.000001" });
    expect(error.explain).not.toContain("$");
  });

  it("stays the plain ask for all that is held when it is worth the usual least: its value isn't why", () => {
    expect(suggestAmount(TOO_LOW, TOKEN, AMOUNT, 3, { verb: "withdraw", held: AMOUNT })).toBe(TOO_LOW);
  });

  it("stays the plain ask without a price when more is held than was asked for", () => {
    expect(suggestAmount(TOO_LOW, TOKEN, AMOUNT, null, { verb: "withdraw", held: AMOUNT + 1n })).toBe(TOO_LOW);
  });

  it("sets the pick's other arguments with the amount, and none for a swap", () => {
    const pick = (pickArgs?: Record<string, string>) =>
      suggestAmount(TOO_LOW, TOKEN, AMOUNT, 0.001, { pickArgs }).recovery;
    expect(pick({ unit: "shares" })).toMatchObject({
      choices: [{ change: { set: { amount: "0.0015", unit: "shares" } } }],
    });
    expect(pick()).toMatchObject({ choices: [{ change: { set: { amount: "0.0015" } } }] });
    expect(pick()).not.toHaveProperty("choices.0.change.set.unit");
  });
});

describe("checkMarket", () => {
  const LOG = { "chain.key": "sonic", "dst_chain.key": "sonic", "token.address": "0x1", "dst_token.address": "0x2" };
  const refusal = (verb?: string) => {
    try {
      checkMarket({ usdIn: 10, usdOut: 1 }, LOG, verb);
    } catch (error) {
      return error as ActionError;
    }
    throw new Error("not refused");
  };

  it("words an off-market quote by what the user was doing: a swap unless told", () => {
    expect(refusal().explain).toContain("So the swap wasn't prepared (error.usdValue sent, error.usdOut received).");
    expect(refusal("deposit").explain).toContain("So the deposit wasn't prepared");
    expect(refusal("withdraw").explain).toContain("On a small withdraw, fixed fees");
    expect(refusal("withdraw").explain).not.toContain("swap");
  });
});
