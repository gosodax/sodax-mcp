import { describe, expect, it } from "vitest";
import { toChain } from "../shared/resolver.js";
import { pinnedSourceOf } from "../shared/sources/index.js";
import type { Source } from "../shared/sources/types.js";
import { ARBITRUM, BASE, SOLANA } from "./__fixtures__/reads.js";
import { MM_SOURCE_ACTIONS, checkMmSource, mmSourceFor, payoutChains, rateLimitReadable } from "./sources.js";
import { MM_ACTIONS } from "./types.js";

const SONIC = "sonic";
const SUI = "sui";
const NON_EVM = [SOLANA, "stellar", "near", "injective-1"];

const sourceOn = (chainKey: string): Source => {
  const pinned = pinnedSourceOf(chainKey);
  if (!pinned) throw new Error(`no source on ${chainKey}`);
  return { ...pinned, chain: toChain(chainKey) };
};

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
  it("has every action on for every family but Sui, whose deposit can't be checked here", () => {
    const { SUI: sui, ...others } = MM_SOURCE_ACTIONS;
    for (const actions of Object.values(others)) expect(actions).toEqual(MM_ACTIONS);
    expect(sui).toEqual(["withdraw", "borrow"]);
  });

  it.each(MM_ACTIONS)("takes a %s from an EVM spoke and from each other family's chain", action => {
    expect(() => checkMmSource(sourceOn(ARBITRUM), action)).not.toThrow();
    expect(mmSourceFor(toChain(BASE), action)).toMatchObject({ kind: "spoke", chain: { key: BASE } });
    for (const chainKey of NON_EVM) {
      expect(mmSourceFor(toChain(chainKey), action)).toMatchObject({ kind: "spoke", chain: { key: chainKey } });
    }
  });

  it("takes a withdraw or a borrow from Sui, and refuses its supply and repay naming the chains that work", () => {
    for (const action of ["withdraw", "borrow"] as const) {
      expect(mmSourceFor(toChain(SUI), action)).toMatchObject({ adapter: { family: "SUI" } });
    }
    for (const action of ["supply", "repay"] as const) {
      const refusal = refusalOf(() => mmSourceFor(toChain(SUI), action));
      expect(refusal).toMatchObject({
        code: "UNSUPPORTED_SOURCE",
        message: `A ${action} can't start from Sui here yet.`,
      });
      const keys = refusal.details.sourceChains.map(({ key }) => key);
      expect(keys).toEqual(expect.arrayContaining([ARBITRUM, ...NON_EVM]));
      expect(keys).not.toContain(SUI);
    }
    // Only a supply is offered another chain: a repay's chain is its position's.
    const supply = refusalOf(() => mmSourceFor(toChain(SUI), "supply"));
    expect(supply.explain).toContain("Solana");
    expect(supply.recovery).toMatchObject({ kind: "pick" });
    const repay = refusalOf(() => mmSourceFor(toChain(SUI), "repay"));
    expect(repay.explain).toMatch(
      /^A repay can start only from .*Arbitrum.*: one from there pays a position on Sui that names it as toChain and its address as toAddress\.$/,
    );
    expect(refusalOf(() => mmSourceFor(toChain("no-such-chain"), "withdraw")).explain).toBe(
      "A withdraw acts on the position of the chain it is signed on, and these tools can't sign one on No-such-chain yet.",
    );
    expect(repay.recovery).toBeUndefined();
    // A position on a chain nothing is signed on can't be named either: no hint to.
    expect(refusalOf(() => mmSourceFor(toChain("bitcoin"), "repay")).explain).toMatch(
      /^A repay can start only from .*Arbitrum.*, and a position on Bitcoin can't be repaid here yet\.$/,
    );
  });

  it.each(MM_ACTIONS)("takes a %s from the hub, where the wallet router runs it", action => {
    expect(mmSourceFor(toChain(SONIC), action)).toMatchObject({ kind: "hub", chain: { key: SONIC } });
    expect(() => checkMmSource(sourceOn(SONIC), action)).not.toThrow();
  });

  it("names the hub among the chains that work when it refuses one", () => {
    const refusal = refusalOf(() => mmSourceFor(toChain(SUI), "supply"));
    expect(refusal.details.sourceChains.map(({ key }) => key)).toEqual(expect.arrayContaining([SONIC, ARBITRUM]));
  });

  it("refuses a chain with no pinned source the same way", () => {
    expect(() => mmSourceFor(toChain("no-such-chain"), "borrow")).toThrow(
      expect.objectContaining({ code: "UNSUPPORTED_SOURCE" }),
    );
  });
});

describe("the payout chains", () => {
  it("are the chains of every family the money market lists, the hub included, and none without a pinned source", () => {
    const keys = payoutChains();
    expect(keys).toEqual(expect.arrayContaining([SONIC, ARBITRUM, BASE, SUI, ...NON_EVM]));
    for (const key of keys) expect(pinnedSourceOf(key)).toBeDefined();
    expect(keys).not.toEqual(expect.arrayContaining(["bitcoin"]));
  });

  it("leave no rate limit unread on an EVM spoke, on NEAR, or on the hub, which has none", () => {
    for (const key of [ARBITRUM, SONIC, "near"]) expect(rateLimitReadable(key)).toBe(true);
    const unread = [SUI, ...NON_EVM.filter(key => key !== "near"), "no-such-chain"];
    for (const key of unread) expect(rateLimitReadable(key)).toBe(false);
  });
});
