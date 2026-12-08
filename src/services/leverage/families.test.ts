import { describe, expect, it } from "vitest";
import { toChain } from "../shared/resolver.js";
import { initSodax } from "../sodax.js";
import { checkWithdrawTo } from "./families.js";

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
