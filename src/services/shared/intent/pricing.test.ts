import { describe, expect, it } from "vitest";
import { ActionError } from "../errors.js";
import { suggestAmount } from "./pricing.js";

const TOKEN = { decimals: 18, symbol: "lsodaWEETH" };
const TOO_LOW = new ActionError("AMOUNT_TOO_LOW", "The amount is too small for the swap service to quote.");
// 1e-6 of the token worth $0.001: the usual least ($1.5) is 0.0015.
const AMOUNT = 10n ** 12n;

describe("suggestAmount", () => {
  it("never offers more than is held: all of it, when that is enough", () => {
    // At $0.0007 the least is about 0.0021428, rounded up to 0.00215: more than the 0.002145 held.
    const error = suggestAmount(TOO_LOW, TOKEN, AMOUNT, 0.0007, "withdraw", 2_145_000_000_000_000n);
    expect(error.details).toMatchObject({ suggestedAmount: "0.002145" });
  });

  it("ends when all that is held is worth less than the usual least", () => {
    const error = suggestAmount(TOO_LOW, TOKEN, AMOUNT, 0.001, "withdraw", 1_000n);
    expect(error.recovery).toBeUndefined();
    expect(error.details).toMatchObject({ held: "0.000000000000001" });
    expect(error.explain).toContain("too little to withdraw on its own");
  });
});
