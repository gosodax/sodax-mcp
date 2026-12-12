import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../services/logger.js";
import builds from "../services/shared/__fixtures__/non-evm-builds.json" with { type: "json" };
import fixtures from "../services/shared/__fixtures__/non-evm-txs.json" with { type: "json" };
import SOLANA_SENT from "../services/shared/__fixtures__/solana-sent.json" with { type: "json" };
import { clearSwapCatalogCache } from "../services/shared/intent/catalog.js";
import { type IntentJson, buildNonEvmCancel, createIntentPayload, getSolanaTx, initSodax } from "../services/sodax.js";
import { clearCache } from "../services/sodaxApi.js";
import { swapRecords } from "../services/swap/flow.js";
import { NOW, cacheQuote, callTool, stubBackend } from "./__fixtures__/swapBackend.js";

// Unit tests don't reach a chain: the SDK's cancel build is scripted per test, and a Solana swap's transaction is the
// real one's as recorded.
vi.mock("../services/sodax.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/sodax.js")>();
  return { ...actual, buildNonEvmCancel: vi.fn(), getSolanaTx: vi.fn() };
});

// The hub took every deposit it ran: its calls ran and created the intent.
vi.mock("../services/shared/hubTx.js", () => ({
  hookFailedIn: async () => false,
  createdIntentIn: async () => true,
  clearHubReceipts: () => undefined,
}));

await initSodax();

interface RealSwap {
  chainKey: "solana" | "sui";
  txHash: string;
  intent: IntentJson;
}

/** A real mainnet swap deposit of a family (`non-evm-txs.json`). */
const REAL: Record<"solana" | "sui", RealSwap> = {
  solana: { chainKey: "solana", txHash: fixtures.solana.txHash, intent: fixtures.solana.intent },
  sui: { chainKey: "sui", txHash: fixtures.sui.txHash, intent: fixtures.sui.intent },
};

/** The quote the swap was made from, as prepare keeps it, at a time before its deadline. */
const quoteOf = (swap: RealSwap) => {
  vi.setSystemTime((Number(swap.intent.deadline) - 600) * 1000);
  return cacheQuote({
    srcChainKey: swap.chainKey,
    srcAddress: "sender",
    intent: swap.intent,
    relayData: { address: swap.intent.creator, payload: createIntentPayload(swap.intent) as string },
  });
};

const cancel = (args: Record<string, unknown>) => callTool("sodax_swap_cancel", args);

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  clearSwapCatalogCache();
  clearCache();
  await swapRecords.clear();
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
  vi.spyOn(logger, "info").mockImplementation(() => undefined);
  vi.mocked(getSolanaTx).mockImplementation(async signature =>
    signature === SOLANA_SENT.swap.signature ? SOLANA_SENT.swap.tx : null,
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(buildNonEvmCancel).mockReset();
});

describe("a swap from a non-EVM spoke, cancelled", () => {
  const HUB_TX = `0x${"b".repeat(64)}`;
  const row = { status: "failed", result: { dstIntentTxHash: HUB_TX } };
  const quoted = async (swap: RealSwap) => (await quoteOf(swap)).id;

  it("is built by the SDK from the quote's intent, as the family's wallet takes it", async () => {
    const swap = REAL.sui;
    // The SDK's live build of a Sui cancel: its sender left unset.
    const built = builds.sui.cancel;
    vi.mocked(buildNonEvmCancel).mockResolvedValue({ ...built, value: 0n });
    stubBackend({ row });
    const { out } = await cancel({ txHash: swap.txHash, quoteId: await quoted(swap) });
    expect(out.status).toBe("ready");
    expect(out.steps).toEqual([
      {
        kind: "cancel",
        chainKey: "sui",
        chainType: "SUI",
        tx: { ...built, value: "0", data: JSON.stringify({ ...JSON.parse(built.data), sender: built.from }) },
      },
    ]);
    expect(buildNonEvmCancel).toHaveBeenCalledWith("sui", swap.intent);
    expect(out.nextStep).toContain("Transaction.from");
  });

  it("refuses a Solana cancel the SDK built to another program than the packaged connection", async () => {
    vi.mocked(buildNonEvmCancel).mockResolvedValue({ from: "sender", to: "Fake1111111111111111111111111111" });
    stubBackend({ row });
    const { out } = await cancel({ txHash: REAL.solana.txHash, quoteId: await quoted(REAL.solana) });
    expect(out.error.code).toBe("SWAP_MISMATCH");
  });

  it("says what to check when the SDK can't build the cancel", async () => {
    vi.mocked(buildNonEvmCancel).mockRejectedValue(new Error("SDK call failed"));
    stubBackend({ row });
    const { out } = await cancel({ txHash: REAL.sui.txHash, quoteId: await quoted(REAL.sui) });
    expect(out.error).toMatchObject({
      code: "CHAIN_UNAVAILABLE",
      message: "Couldn't prepare the cancel on Sui right now.",
    });
  });
});
