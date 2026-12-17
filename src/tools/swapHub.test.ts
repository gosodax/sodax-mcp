import { spokeChainConfig } from "@sodax/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../services/logger.js";
import { clearSwapCatalogCache } from "../services/shared/intent/catalog.js";
import { checkSent } from "../services/shared/sentTx.js";
import { initSodax, intentHash } from "../services/sodax.js";
import { clearCache } from "../services/sodaxApi.js";
import { swapRecords } from "../services/swap/flow.js";
import { CREATOR, INTENT, NOW, TX, cacheQuote, callTool, stubBackend } from "./__fixtures__/swapBackend.js";

const SONIC_TX = `0x${"5".repeat(64)}`;
// A swap from the hub: its source is the hub's relay id, and the sender's router is the creator.
const HUB_INTENT = { ...INTENT, srcChain: "146", dstChain: "23" };
// The hub took every deposit it ran: its calls ran and created the intent.
// What the chain shows of the swap's own transaction: this quote's transfer alone, once a test says so.
vi.mock("../services/shared/sentTx.js", async importOriginal => {
  const original = await importOriginal<typeof import("../services/shared/sentTx.js")>();
  return { ...original, checkSent: vi.fn(original.checkSent) };
});
vi.mock("../services/shared/hubTx.js");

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

describe("a swap from a spoke whose cancel the relay doesn't take", () => {
  afterEach(() => vi.mocked(checkSent).mockReset());

  it("waits out a 60-minute deadline past the retry bound, then sends the agent to track the refund", async () => {
    vi.mocked(checkSent).mockResolvedValue("ok");
    const calls = stubBackend({ relay: () => Response.json({ result: { success: false, message: "no" } }) });
    const deadline = NOW + 60 * 60_000;
    const { id: quoteId } = await cacheQuote({ intent: { ...INTENT, deadline: String(deadline / 1000) } });
    const args = { txHash: TX, quoteId, cancelTxHash: `0x${"c".repeat(64)}` };
    const refused = (afterSec: number) => ({
      error: { code: "UPSTREAM_UNAVAILABLE" },
      terminal: false,
      nextAction: { type: "call_tool", tool: "sodax_swap_cancel", args, afterSec },
    });
    expect((await cancel(args)).out).toMatchObject(refused(3600));
    expect(calls.some(({ path }) => path === "/intents/submit")).toBe(true);
    // Called again early, it is still told to wait for the deadline.
    vi.setSystemTime(NOW + 20 * 60_000);
    expect((await cancel(args)).out).toMatchObject(refused(2400));
    vi.setSystemTime(Date.now() + 2400 * 1000);
    const { out: late } = await cancel(args);
    expect(late).toMatchObject({
      status: "not_cancellable",
      reason: "too_late",
      terminal: false,
      nextAction: { type: "call_tool", tool: "sodax_swap_submit_and_track", args: { txHash: TX, quoteId } },
    });
  });
});
