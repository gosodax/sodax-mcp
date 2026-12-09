import { solverConfig, spokeChainConfig } from "@sodax/types";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { initSodax } from "../sodax.js";
import { fixtureCatalog } from "./__fixtures__/catalog.js";
import { chainRead, logRelayData, sourceChainFor } from "./chain.js";
import { ActionError } from "./errors.js";
import { toChain } from "./resolver.js";
import { HUB } from "./sources/evm.js";
import { pinnedSourceOf } from "./sources/index.js";
import { SUI } from "./sources/sui.js";
import { NON_EVM_SOURCE_TYPES } from "./sources/types.js";

const ARBITRUM = toChain("0xa4b1.arbitrum");

beforeAll(() => initSodax());

afterEach(() => {
  vi.restoreAllMocks();
});

// Quote, track and cancel all take the source chain from here.
describe("sourceChainFor", () => {
  it("takes an EVM spoke's chain id from the SDK config", () => {
    expect(sourceChainFor(fixtureCatalog(), ARBITRUM)).toMatchObject({ chainId: 42161 });
  });

  it("keeps the SDK config's chain id when the live one differs, which only the quote refuses", () => {
    const catalog = fixtureCatalog();
    catalog.chains[ARBITRUM.key] = { ...catalog.chains[ARBITRUM.key], chainId: 8453 };
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    expect(sourceChainFor(catalog, ARBITRUM)).toMatchObject({ chainId: 42161 });
    expect(error).not.toHaveBeenCalled();
  });

  it("takes sui, a non-EVM spoke, with its asset manager and connection from the SDK config", () => {
    const { assetManager, connection } = spokeChainConfig.sui.addresses;
    expect(sourceChainFor(fixtureCatalog(), toChain("sui"))).toEqual({
      kind: "spoke",
      adapter: SUI,
      swapContract: assetManager,
      connection,
    });
  });

  // With no live chain config, there's no list to name or offer: before a send the chain is asked for; after one the
  // track tools take none to change, so the calls end.
  it.each([false, true])("refuses with no source to name (sent: %s)", sent => {
    const catalog = { ...fixtureCatalog(), chains: {} };
    let refusal: unknown;
    try {
      sourceChainFor(catalog, toChain("0x1.icon"), sent);
    } catch (error) {
      refusal = error;
    }
    const field = sent ? "chain" : "fromChain";
    expect(refusal).toMatchObject({
      code: "UNSUPPORTED_SOURCE",
      details: { field },
      recovery: sent ? { kind: "end" } : { kind: "ask", fields: [{ name: field }] },
    });
    expect((refusal as ActionError).explain).toBeUndefined();
  });

  it("refuses ICON, which isn't a source here", () => {
    expect(() => sourceChainFor(fixtureCatalog(), toChain("0x1.icon"))).toThrow(
      expect.objectContaining({
        code: "UNSUPPORTED_SOURCE",
        // As the live catalog has them: the fixture's.
        details: {
          field: "fromChain",
          sourceChains: expect.arrayContaining([
            { key: "sonic", name: "Sonic" },
            { key: "0xa4b1.arbitrum", name: "Arbitrum" },
            { key: "sui", name: "Sui" },
          ]),
        },
      }),
    );
  });

  // The swap tx itself creates the intent there: no connection carries it.
  it("takes sonic, the hub, with the intents contract and no connection", () => {
    expect(sourceChainFor(fixtureCatalog(), toChain("sonic"))).toEqual({
      kind: "hub",
      adapter: HUB,
      chainId: 146,
      swapContract: solverConfig.intentsContract,
    });
  });
});

// The chain support tool says from this whether a swap can start on a chain.
describe("a chain the money market can't start from", () => {
  const catalog = { ...fixtureCatalog(), product: "moneyMarket" as const };
  // Its track call alone asks: a prepare refuses in the action's own words (`mmSourceFor`).
  const refused = () => {
    try {
      sourceChainFor(catalog, toChain("0x1.icon"), true);
    } catch (error) {
      return error as ActionError;
    }
    throw new Error("not refused");
  };

  it("is refused in the money market's words, and ends the calls: the action was sent", () => {
    const error = refused();
    expect(error.message).toBe("Money market actions from ICON aren't supported here.");
    expect(error.explain).toMatch(/^A money market action here was sent from one of .*Arbitrum/);
    expect(error.details).toMatchObject({ field: "chain" });
    expect(error.recovery).toEqual({ kind: "end" });
  });
});

describe("pinnedSourceOf", () => {
  // Each non-EVM family's adapter uses the SDK's one service for it: a second chain of a family would be built on
  // the first one's, so it isn't a source until its adapter learns to pick (and this test says so).
  it.each(NON_EVM_SOURCE_TYPES)("finds one %s chain in the SDK config, which a swap can start from", type => {
    const chains = Object.entries(spokeChainConfig).filter(([, config]) => config.chain.type === type);
    expect(chains).toHaveLength(1);
    const source = pinnedSourceOf(chains[0][0]);
    expect(source?.adapter.family).toBe(type);
    expect(source).toMatchObject({ kind: "spoke" });
  });

  it.each([
    ["sonic", true],
    ["0xa4b1.arbitrum", true],
    ["0x2105.base", true],
    ["sui", true],
    ["solana", true],
    ["near", true],
    ["stellar", true],
    ["injective-1", true],
    ["bitcoin", false],
    ["stacks", false],
    ["0x1.icon", false],
    ["atlantis", false],
  ])("%s → %s", (key, startsSwap) => {
    expect(pinnedSourceOf(key) !== undefined).toBe(startsSwap);
  });
});

describe("a chain read", () => {
  it("keeps a refusal the read made, and turns a bare failure into the chain's, naming it", async () => {
    const own = new ActionError("UNKNOWN_TOKEN", "no");
    await expect(chainRead(ARBITRUM, async () => Promise.reject(own))).rejects.toBe(own);
    const bare = Object.assign(new Error("https://rpc.example/key"), { code: "UNKNOWN_TOKEN" });
    const failed = await chainRead(ARBITRUM, async () => Promise.reject(bare)).catch((error: unknown) => error);
    expect(failed).toMatchObject({ code: "CHAIN_UNAVAILABLE", details: { chainKey: ARBITRUM.key } });
    expect(JSON.stringify(failed)).not.toContain("rpc.example");
  });
});

describe("logRelayData", () => {
  const relayData = { address: `0x${"ab".repeat(20)}`, payload: "0x1234" };

  it("logs the relay data of a prepare whose chain commits only its hash, and of no other", () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const solana = pinnedSourceOf("solana");
    const arbitrum = pinnedSourceOf("0xa4b1.arbitrum");
    if (!solana || !arbitrum) throw new Error("no source");
    logRelayData(arbitrum, { "chain.key": "0xa4b1.arbitrum", "quote.id": "q1" }, relayData);
    expect(info).not.toHaveBeenCalled();
    logRelayData(solana, { "chain.key": "solana", "bridge.id": "b1" }, relayData);
    expect(info).toHaveBeenCalledExactlyOnceWith(
      { "chain.key": "solana", "bridge.id": "b1", "relay.address": relayData.address, "relay.payload": "0x1234" },
      expect.any(String),
    );
  });
});
