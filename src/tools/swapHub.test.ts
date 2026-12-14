import { EvmHubProvider } from "@sodax/sdk";
import { spokeChainConfig } from "@sodax/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../services/logger.js";
import { clearSwapCatalogCache } from "../services/shared/intent/catalog.js";
import { checkSent } from "../services/shared/sentTx.js";
import { initSodax, intentHash } from "../services/sodax.js";
import { clearCache } from "../services/sodaxApi.js";
import { swapRecords } from "../services/swap/flow.js";
import { CREATOR, INTENT, NOW, cacheQuote, callTool, stubBackend } from "./__fixtures__/swapBackend.js";

const SONIC_TX = `0x${"5".repeat(64)}`;
// A swap from the hub: its source is the hub's relay id, and the sender's router is the creator.
const HUB_INTENT = { ...INTENT, srcChain: "146", dstChain: "23" };
// The hub took every deposit it ran: its calls ran and created the intent.
// What the chain shows of the swap's own transaction: this quote's transfer alone, once a test says so.
vi.mock("../services/shared/sentTx.js", async importOriginal => {
  const original = await importOriginal<typeof import("../services/shared/sentTx.js")>();
  return { ...original, checkSent: vi.fn(original.checkSent) };
});
vi.mock("../services/shared/hubTx.js", () => ({
  hookFailedIn: async () => false,
  createdIntentIn: async () => true,
  clearHubReceipts: () => undefined,
}));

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
  // The SDK's cancel owner check reads the sender's hub wallet: it is the intent's creator.
  vi.spyOn(EvmHubProvider.prototype, "getUserHubWalletAddress").mockResolvedValue(CREATOR as `0x${string}`);
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
  vi.spyOn(logger, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a swap from Sonic, the hub", () => {
  describe("cancelled", () => {
    // Posted to the solver, so the row names the intent it followed; its transaction shows it sends that one alone.
    const row = { status: "failed", result: { dstIntentTxHash: SONIC_TX, intent_hash: intentHash(HUB_INTENT) } };

    it("through the user's wallet router on Sonic, with no value", async () => {
      vi.mocked(checkSent).mockResolvedValueOnce("ok");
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
