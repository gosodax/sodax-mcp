import { describe, expect, it } from "vitest";
import { toChain } from "../shared/resolver.js";
import { pinnedSourceOf } from "../shared/sources/index.js";
import { ARBITRUM, BASE, SOLANA } from "./__fixtures__/reads.js";
import { MM_NON_EVM_CHAINS, isMmChain, mmChains, mmSourceFor, rateLimitReadable } from "./sources.js";
import { MM_ACTIONS } from "./types.js";

const SONIC = "sonic";
const SUI = "sui";
const NON_EVM = [SOLANA, SUI, "stellar", "near", "injective-1"];

type Refusal = {
  code: string;
  message: string;
  explain: string;
  details: { field: string; sourceChains: { key: string }[] };
  recovery?: { kind: string };
};
const refusalOf = (run: () => unknown): Refusal => {
  try {
    run();
  } catch (error) {
    return error as Refusal;
  }
  throw new Error("not refused");
};

describe("where a money market action starts", () => {
  it.each(MM_ACTIONS)("takes a %s from an EVM spoke and from each other family's chain, Sui included", action => {
    expect(mmSourceFor(toChain(BASE), action)).toMatchObject({ kind: "spoke", chain: { key: BASE } });
    for (const chainKey of NON_EVM) {
      expect(mmSourceFor(toChain(chainKey), action)).toMatchObject({ kind: "spoke", chain: { key: chainKey } });
    }
  });

  it.each(MM_ACTIONS)("takes a %s from the hub, where the wallet router runs it", action => {
    expect(mmSourceFor(toChain(SONIC), action)).toMatchObject({ kind: "hub", chain: { key: SONIC } });
  });

  it("refuses a chain with no pinned source, naming the chains that work, the hub among them", () => {
    const supply = refusalOf(() => mmSourceFor(toChain("bitcoin"), "supply"));
    expect(supply).toMatchObject({
      code: "UNSUPPORTED_SOURCE",
      message: "A supply can't start from Bitcoin here yet.",
    });
    const keys = supply.details.sourceChains.map(({ key }) => key);
    expect(keys).toEqual(expect.arrayContaining([SONIC, ARBITRUM, ...NON_EVM]));
    expect(keys).not.toContain("bitcoin");
    expect(supply.explain).toContain("Solana");
    // Only a supply is offered another chain: a repay's chain is its position's.
    expect(supply.recovery).toMatchObject({ kind: "pick" });
    const repay = refusalOf(() => mmSourceFor(toChain("bitcoin"), "repay"));
    expect(repay.explain).toMatch(
      /^A repay can start only from .*Arbitrum.*, and a position on Bitcoin can't be repaid here yet\.$/,
    );
    expect(repay.recovery).toBeUndefined();
    expect(refusalOf(() => mmSourceFor(toChain("no-such-chain"), "withdraw")).explain).toBe(
      "A withdraw acts on the position of the chain it is signed on, and these tools can't sign one on No-such-chain yet.",
    );
  });
});

describe("the money market's chains", () => {
  it("are those of every family it lists, the hub included, and none without a pinned source", () => {
    const keys = mmChains().map(({ key }) => key);
    expect(keys).toEqual(expect.arrayContaining([SONIC, ARBITRUM, BASE, ...NON_EVM]));
    for (const key of keys) expect(pinnedSourceOf(key)).toBeDefined();
    expect(keys).not.toContain("bitcoin");
    expect(isMmChain(SUI)).toBe(true);
    expect(isMmChain("bitcoin")).toBe(false);
  });

  it("are named in the tool texts, every non-EVM one and no other", () => {
    const nonEvm = mmChains().filter(({ key }) => pinnedSourceOf(key)?.adapter.family !== "EVM");
    expect(MM_NON_EVM_CHAINS.split(/, | or /).sort()).toEqual(nonEvm.map(({ name }) => name).sort());
  });

  it("leave no rate limit unread on an EVM spoke or on the hub, which has none", () => {
    for (const key of [ARBITRUM, SONIC]) expect(rateLimitReadable(key)).toBe(true);
    for (const key of [...NON_EVM, "no-such-chain"]) expect(rateLimitReadable(key)).toBe(false);
  });
});
