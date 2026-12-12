import { describe, expect, it } from "vitest";
import { findToken, nativeToken } from "../shared/tokens.js";
import { getMoneyMarketCatalog } from "./catalog.js";

const ARBITRUM = "0xa4b1.arbitrum";

describe("the money market catalog", () => {
  const catalog = getMoneyMarketCatalog();

  it("lists the packaged money market tokens, worded for the money market", () => {
    expect(catalog.product).toBe("moneyMarket");
    expect(Object.keys(catalog.tokens)).toHaveLength(22);
    expect(Object.values(catalog.tokens).flat()).toHaveLength(244);
  });

  it("finds a listed token and no other", () => {
    const usdc = catalog.tokens[ARBITRUM]?.find(token => token.symbol === "USDC");
    expect(usdc).toBeDefined();
    expect(findToken(catalog, ARBITRUM, usdc?.address ?? "")).toBe(usdc);
    expect(findToken(catalog, ARBITRUM, `0x${"9".repeat(40)}`)).toBeUndefined();
  });

  it("knows every chain's gas token, listed or not", () => {
    for (const chainKey of Object.keys(catalog.tokens)) {
      expect(nativeToken(catalog, chainKey) ?? catalog.natives?.[chainKey], chainKey).toBeDefined();
    }
  });
});
