/**
 * The swap catalog, loaded live as a caller without a key loads it: `pnpm test:contract`. It fails if the token list
 * moves or starts asking for a key.
 */

import { expect, it } from "vitest";
import { findToken } from "../tokens.js";
import { getSwapCatalog } from "./catalog.js";

it("loads the swap tokens and their chains without a key", async () => {
  const catalog = await getSwapCatalog();
  expect(findToken(catalog, "0xa4b1.arbitrum", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831")).toMatchObject({
    symbol: "USDC",
    decimals: 6,
  });
  expect(catalog.chains["0xa4b1.arbitrum"]).toMatchObject({ type: "EVM", chainId: 42161 });
});
