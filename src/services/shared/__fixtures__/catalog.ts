/**
 * Test helpers around the recorded catalog sources: the live swap token list and chain
 * config on 2026-10-26, trimmed to seven chains, plus one bad token entry. Not built.
 */

import { readFileSync } from "node:fs";
import { SODAX_SWAPS_BASE_URL } from "../../../constants.js";
import { type TokenCatalog, parseCatalog } from "../tokens.js";

export function fixtureText(name: "swap-tokens.json" | "chain-configs.json"): string {
  return readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
}

export function fixtureCatalog(): TokenCatalog {
  return parseCatalog(JSON.parse(fixtureText("swap-tokens.json")), JSON.parse(fixtureText("chain-configs.json")));
}

/** A `fetch` serving the two catalog sources; `tokens` and `configs` replace the recorded ones. */
export function catalogFetch(
  tokens = fixtureText("swap-tokens.json"),
  configs = fixtureText("chain-configs.json"),
): typeof fetch {
  return async input => {
    const url = String(input);
    if (url.endsWith("/v2/be/config/swap/tokens")) return new Response(tokens);
    if (url.endsWith("/v1/be/config/spoke/all-chains-configs")) return new Response(configs);
    throw new Error(`unexpected fetch ${url}`);
  };
}

/** The same sources while every Swaps API route refuses a call without a key. */
export function catalogFetchKeyRequired(): typeof fetch {
  const serve = catalogFetch();
  return async (input, init) =>
    String(input).startsWith(`${SODAX_SWAPS_BASE_URL}/`)
      ? Response.json({ message: "API key required" }, { status: 401 })
      : serve(input, init);
}
