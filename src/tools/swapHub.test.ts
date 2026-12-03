import { spokeChainConfig } from "@sodax/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../services/logger.js";
import { clearSwapCatalogCache } from "../services/shared/intent/catalog.js";
import { initSodax, intentHash } from "../services/sodax.js";
import { clearCache } from "../services/sodaxApi.js";
import { swapRecords } from "../services/swap/flow.js";
import { CREATOR, INTENT, NOW, cacheQuote, callTool, stubBackend } from "./__fixtures__/swapBackend.js";

const SONIC_TX = `0x${"5".repeat(64)}`;
// A swap from the hub: its source is the hub's relay id, and the sender's router is the creator.
const HUB_INTENT = { ...INTENT, srcChain: "146", dstChain: "23" };
await initSodax();

const cancel = (args: Record<string, unknown>) => callTool("sodax_swap_cancel", args);

const hubQuote = () =>
  cacheQuote({
    srcChainKey: "sonic",
    dstChainKey: "0xa4b1.arbitrum",
    intent: HUB_INTENT,
    relayData: { address: CREATOR, payload: "0x" },
  });

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  clearSwapCatalogCache();
  clearCache();
  await swapRecords.clear();
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
  vi.spyOn(logger, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a swap from Sonic, the hub", () => {
  describe("cancelled", () => {
    // Posted to the solver, so the row names the intent it followed: the transaction is this quote's swap.
    const row = { status: "failed", result: { dstIntentTxHash: SONIC_TX, intent_hash: intentHash(HUB_INTENT) } };

    it("through the user's wallet router on Sonic, with no value", async () => {
      stubBackend({ row });
      const { out } = await cancel({ txHash: SONIC_TX, quoteId: (await hubQuote()).id });
      expect(out.status).toBe("ready");
      expect(out.steps).toEqual([
        {
          kind: "cancel",
          chainId: 146,
          tx: expect.objectContaining({
            from: HUB_INTENT.srcAddress,
            to: spokeChainConfig.sonic.addresses.walletRouter,
            value: "0x0",
            chainId: "0x92",
          }),
        },
      ]);
    });
  });
});
