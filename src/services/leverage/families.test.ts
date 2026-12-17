import { describe, expect, it } from "vitest";
import { toChain } from "../shared/resolver.js";
import { NON_EVM_SOURCE_TYPES } from "../shared/sources/types.js";
import { initSodax } from "../sodax.js";
import { checkWithdrawTo, leverageOn } from "./families.js";

await initSodax();

describe("checkWithdrawTo", () => {
  // The SDK won't build a vault withdraw to Bitcoin: priced, it would only fail at the prepare.
  it("refuses Bitcoin, asking for another chain and a token on it", () => {
    expect(() => checkWithdrawTo(toChain("bitcoin"))).toThrow(
      expect.objectContaining({ code: "UNSUPPORTED_CHAIN", recovery: expect.objectContaining({ kind: "ask" }) }),
    );
  });

  it("lets any other chain through", () => {
    expect(() => checkWithdrawTo(toChain("0xa86a.avax"))).not.toThrow();
  });
});

describe("the families a deposit or withdraw starts from", () => {
  // LEVERAGE_SOURCES names EVM chains alone (Sonic is one): switching another family on changes it too.
  it("are the EVM ones alone, as LEVERAGE_SOURCES says", () => {
    const on = NON_EVM_SOURCE_TYPES.filter(family => leverageOn(family, "deposit") || leverageOn(family, "withdraw"));
    expect(on).toEqual([]);
    expect(leverageOn("EVM", "deposit") && leverageOn("EVM", "withdraw")).toBe(true);
  });
});
