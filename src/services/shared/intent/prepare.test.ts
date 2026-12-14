import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../logger.js";
import { runWithRequestContext } from "../../requestContext.js";
import { initSodax } from "../../sodax.js";
import { SWAP, swapRecords } from "../../swap/flow.js";
import { MemoryRecordBackend } from "../recordStore.js";
import { toChain } from "../resolver.js";
import { pinnedSourceOf } from "../sources/index.js";
import { type Leg, keepIntent } from "./prepare.js";
import type { BuiltIntent } from "./types.js";

const BUILT: BuiltIntent = JSON.parse(
  readFileSync(new URL("../__fixtures__/built-intent-eth.json", import.meta.url), "utf8"),
);
const KEPT = "Kept the relay data of a prepare whose chain commits only its hash";

beforeAll(() => initSodax());

beforeEach(() => {
  swapRecords.use(new MemoryRecordBackend());
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** The fixture's intent kept as a swap prepared from `chainKey`. */
function keepFrom(chainKey: string) {
  const pinned = pinnedSourceOf(chainKey);
  if (!pinned) throw new Error(`no source for ${chainKey}`);
  const to: Leg = {
    chain: toChain("0x2105.base"),
    symbol: "USDC",
    address: BUILT.intent.outputToken,
    decimals: 6,
    hubAsset: BUILT.intent.outputToken,
  };
  const from = { chain: toChain(chainKey), symbol: "ETH", address: BUILT.intent.inputToken, amount: "0.002" };
  const summary = {
    from,
    to: { chain: to.chain, symbol: to.symbol, address: to.address, expectedAmount: "5" },
    usdValue: null,
    usdOut: null,
    quotedAt: new Date().toISOString(),
  };
  return runWithRequestContext({ apiKey: "sodax_a" }, () =>
    keepIntent(
      SWAP,
      { summary, quoted: 5_000_000n, minOutput: 4_950_000n, slippageBps: 100, fee: 0n, usd: null },
      {
        deadline: String(Math.floor(Date.now() / 1000) + 30 * 60),
        source: { ...pinned, chain: from.chain },
        to,
        fromAddress: BUILT.intent.srcAddress,
        toAddress: BUILT.intent.dstAddress,
        recipient: "ok",
        built: BUILT,
        prepared: { steps: [] },
      },
    ),
  );
}

describe("keepIntent", () => {
  it("logs a Solana prepare's relay data under its quote id, for a relay by hand if its record is lost", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const { quoteId } = await keepFrom("solana");
    expect(info).toHaveBeenCalledWith(
      {
        "chain.key": "solana",
        "quote.id": quoteId,
        "relay.address": BUILT.relayData.address,
        "relay.payload": BUILT.relayData.payload,
      },
      KEPT,
    );
  });

  it("logs no relay data for a chain whose transaction carries it", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    await keepFrom("0xa4b1.arbitrum");
    expect(info).not.toHaveBeenCalledWith(expect.anything(), KEPT);
  });
});
