import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalogFetch, catalogFetchKeyRequired, fixtureText } from "../services/shared/__fixtures__/catalog.js";
import { clearSwapCatalogCache } from "../services/shared/intent/catalog.js";
import { clearCache } from "../services/sodaxApi.js";
import { swapSourceSupport } from "./sodaxApi.js";

const ARBITRUM = "0xa4b1.arbitrum";
// Whole sentences: "couldn't check right now whether its swap tools can start a swap from it" holds the same words.
const CAN = "This server's swap tools (with a SODAX API key) can start a swap from it.";
const CANNOT = "This server's swap tools can't start a swap from it.";

beforeEach(() => {
  clearSwapCatalogCache();
  clearCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("sodax_check_chain_support on starting a swap", () => {
  it("says a swap can start from the hub and from the spokes the quote takes, of any family it takes", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(catalogFetch());
    expect(await swapSourceSupport("sonic")).toBe(CAN);
    expect(await swapSourceSupport(ARBITRUM)).toBe(CAN);
    expect(await swapSourceSupport("sui")).toBe(CAN);
    expect(await swapSourceSupport("0x1.icon")).toBe(CANNOT);
  });

  it("says so without a key while every Swaps API route asks for one", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(catalogFetchKeyRequired());
    expect(await swapSourceSupport(ARBITRUM)).toBe(CAN);
  });

  it("asks the live catalog, as the quote does, not only the SDK's packaged config", async () => {
    const configs = JSON.parse(fixtureText("chain-configs.json"));
    delete configs[ARBITRUM];
    vi.spyOn(globalThis, "fetch").mockImplementation(catalogFetch(undefined, JSON.stringify(configs)));
    expect(await swapSourceSupport(ARBITRUM)).toBe(CANNOT);
  });

  it("says it couldn't check, rather than guess, when the catalog can't be read", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"));
    expect(await swapSourceSupport(ARBITRUM)).toContain("couldn't check right now");
  });

  it("says the swap tools are off under the kill switch, without reading the catalog", async () => {
    vi.stubEnv("SODAX_SWAP_TOOLS_ENABLED", "false");
    const fetch = vi.spyOn(globalThis, "fetch");
    expect(await swapSourceSupport(ARBITRUM)).toBe("This server's swap tools are turned off.");
    expect(fetch).not.toHaveBeenCalled();
  });
});
