import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SODAX_SWAPS_BASE_URL } from "../../../constants.js";
import { postToDiscord } from "../../discord.js";
import { runWithRequestContext } from "../../requestContext.js";
import { cancelPayload, intentHash } from "../../sodax.js";
import { initSodax } from "../../sodax.js";
import { SWAP, swapRecords } from "../../swap/flow.js";
import { buildCancel } from "../../swap/swapsApi.js";
import { clearAlerts } from "../alerts.js";
import { ActionError } from "../errors.js";
import { clearSubmitMemo } from "../follow.js";
import { createdIntentIn } from "../hubTx.js";
import { MemoryRecordBackend } from "../recordStore.js";
import { type SentTx, checkSent } from "../sentTx.js";
import { getSubmitTxStatus, relaySpokeTx } from "./api.js";
import { cancelIntent } from "./cancel.js";
import { INTENT_KEEP_MS } from "./state.js";
import type { BuiltIntent, SubmitTxStatus } from "./types.js";

vi.mock("../../discord.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../../discord.js")>()),
  postToDiscord: vi.fn(async () => true),
}));
vi.mock("./api.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./api.js")>()),
  getSubmitTxStatus: vi.fn(),
  relaySpokeTx: vi.fn(),
}));
vi.mock("../../swap/swapsApi.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../../swap/swapsApi.js")>()),
  buildCancel: vi.fn(),
}));
vi.mock("../sentTx.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../sentTx.js")>()),
  checkSent: vi.fn(),
}));

vi.mock("../hubTx.js");

await initSodax();

const recorded = (name: string): BuiltIntent =>
  JSON.parse(readFileSync(new URL(`../__fixtures__/${name}`, import.meta.url), "utf8"));
const FROM_SPOKE = recorded("built-intent-eth.json");
const FROM_HUB = recorded("built-intent-sonic.json");
const DEADLINE = Number(FROM_SPOKE.intent.deadline) * 1000;
const NOW = DEADLINE - 10 * 60_000;
const TX = `0x${"a".repeat(64)}`;
const CANCEL_TX = `0x${"c".repeat(64)}`;
const OTHER = `0x${"d".repeat(64)}`;
const HUB_TX = `0x${"1".repeat(64)}`;
const ON_HUB: SubmitTxStatus = { status: "posted_execution", result: { dstIntentTxHash: HUB_TX } };
/**
 * What the chain shows of a sent cancel, or of each cancel by its hash (any other unseen), and of the swap's own
 * transaction: by default, that it is the quote's.
 */
const chainShows = (cancels: SentTx | Record<string, SentTx>, swap: SentTx = "ok") =>
  vi.mocked(checkSent).mockImplementation(async (_source, hash, kind) => {
    if (kind === "swap") return swap;
    return typeof cancels === "string" ? cancels : (cancels[hash] ?? "unseen");
  });

const asKey = <T>(apiKey: string, fn: () => T) => runWithRequestContext({ apiKey }, fn);
const prepare = (built = FROM_SPOKE, srcChainKey = built === FROM_HUB ? "sonic" : "0xa4b1.arbitrum") =>
  asKey("sodax_a", () =>
    swapRecords.put(
      {
        srcChainKey,
        dstChainKey: "0x2105.base",
        srcAddress: built.intent.srcAddress,
        intent: built.intent,
        relayData: built.relayData,
        minimumReceived: { amount: "1", symbol: "USDC", chainName: "Base" },
      },
      Number(built.intent.deadline) * 1000 + INTENT_KEEP_MS,
    ),
  );
const cancel = (quoteId: string, cancelTxHash?: string, apiKey = "sodax_a") =>
  asKey(apiKey, () => cancelIntent(SWAP, { txHash: TX, quoteId, ...(cancelTxHash && { cancelTxHash }) }));
const stored = (quoteId: string) => asKey("sodax_a", () => swapRecords.get(quoteId));
/** The calls that read a cancel on its chain. */
const cancelReads = () => vi.mocked(checkSent).mock.calls.filter(([, , kind]) => kind === "cancel");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  swapRecords.use(new MemoryRecordBackend());
  clearSubmitMemo();
  clearAlerts();
  vi.mocked(getSubmitTxStatus).mockResolvedValue(ON_HUB);
  vi.mocked(relaySpokeTx).mockResolvedValue(true);
  vi.mocked(checkSent).mockResolvedValue("ok");
});
afterEach(() => vi.useRealTimers());

describe("cancelIntent", () => {
  it("answers not_found without its quote, and refuses another key's", async () => {
    expect(await cancel("00000000-0000-4000-8000-000000000000")).toMatchObject({ status: "not_found" });
    const { id } = await prepare();
    await expect(cancel(id, undefined, "sodax_b")).rejects.toMatchObject({ code: "QUOTE_KEY_MISMATCH" });
    expect(buildCancel).not.toHaveBeenCalled();
  });

  it("builds no cancel for a deposit whose hub transaction didn't create the intent: it would undo another's swap", async () => {
    const { id } = await prepare();
    vi.mocked(createdIntentIn).mockResolvedValue(false);
    // Track follows it, and alerts the operator if its funds are held on the hub.
    expect(await cancel(id)).toMatchObject({ status: "not_cancellable", reason: "not_on_hub_yet" });
    expect(createdIntentIn).toHaveBeenCalledWith(HUB_TX, intentHash(FROM_SPOKE.intent));
    expect(buildCancel).not.toHaveBeenCalled();
    expect(postToDiscord).not.toHaveBeenCalled();
    // The hub node not showing it yet is waited for: nothing is built meanwhile.
    vi.mocked(createdIntentIn).mockRejectedValue(new ActionError("CHAIN_UNAVAILABLE", "not yet"));
    await expect(cancel(id)).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE", retryable: true });
    expect(buildCancel).not.toHaveBeenCalled();
  });

  it("builds no cancel for a deposit this server relayed for its refund, which the swap service has no row for", async () => {
    const { id } = await prepare();
    const record = await asKey("sodax_a", () => swapRecords.get(id));
    if (!record || record === "key_mismatch") throw new Error("no record");
    await swapRecords.refundRelayed(record, TX);
    vi.mocked(getSubmitTxStatus).mockResolvedValue(null);
    expect(await cancel(id)).toMatchObject({ status: "not_cancellable", reason: "refunding" });
    expect(buildCancel).not.toHaveBeenCalled();
  });

  it("doesn't call a deposit refunding for another deposit under the same quote relayed for its refund", async () => {
    const { id } = await prepare();
    const record = await asKey("sodax_a", () => swapRecords.get(id));
    if (!record || record === "key_mismatch") throw new Error("no record");
    await swapRecords.refundRelayed(record, `0x${"b".repeat(64)}`);
    vi.mocked(getSubmitTxStatus).mockResolvedValue(null);
    expect(await cancel(id)).toMatchObject({ status: "not_cancellable", reason: "not_submitted" });
    expect(buildCancel).not.toHaveBeenCalled();
  });

  it.each<[string, SubmitTxStatus | null, string]>([
    ["never submitted", null, "not_submitted"],
    ["not on the hub yet", { status: "relaying" }, "not_on_hub_yet"],
    ["filled", { status: "solved", result: { dstIntentTxHash: HUB_TX } }, "solved"],
    ["cancelled", { status: "failed", intentCancelled: true, result: { dstIntentTxHash: HUB_TX } }, "cancelled"],
    ["refunding", { status: "failed", relayedForRefundAt: "t" }, "refunding"],
  ])("builds no cancel for a swap %s", async (_name, row, reason) => {
    const { id } = await prepare();
    vi.mocked(getSubmitTxStatus).mockResolvedValue(row);
    expect(await cancel(id)).toMatchObject({ status: "not_cancellable", reason });
    expect(buildCancel).not.toHaveBeenCalled();
  });

  it("refuses a row the swap service followed for another intent: the hash or the quoteId is another swap's", async () => {
    const { id } = await prepare();
    vi.mocked(getSubmitTxStatus).mockResolvedValue({
      status: "failed",
      result: { dstIntentTxHash: HUB_TX, intent_hash: `0x${"e".repeat(64)}` },
    });
    await expect(cancel(id)).rejects.toMatchObject({
      code: "INVALID_TX_HASH",
      details: { field: "txHash", reason: "other" },
    });
    expect(buildCancel).not.toHaveBeenCalled();
  });

  it("builds no cancel for a swap in a batch of transfers whose row names no intent", async () => {
    const { id } = await prepare();
    vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "failed", result: { dstIntentTxHash: HUB_TX } });
    chainShows("unseen", "multiple");
    await expect(cancel(id)).rejects.toMatchObject({ code: "SWAP_REJECTED", retryable: false });
    expect(buildCancel).not.toHaveBeenCalled();
  });

  it("builds no cancel on a row that doesn't name its intent until the swap's transaction shows it is the quote's", async () => {
    const { id } = await prepare(FROM_HUB);
    // On the hub, not posted to the solver yet: the row names no intent.
    vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "failed", result: { dstIntentTxHash: HUB_TX } });
    vi.mocked(checkSent).mockResolvedValue("other");
    await expect(cancel(id)).rejects.toMatchObject({
      code: "INVALID_TX_HASH",
      details: { field: "txHash", reason: "other" },
    });
    expect(checkSent).toHaveBeenCalledWith(expect.anything(), TX, "swap", intentHash(FROM_HUB.intent));
    vi.mocked(checkSent).mockRejectedValue(new ActionError("CHAIN_UNAVAILABLE", "rpc"));
    await expect(cancel(id)).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE", retryable: true });
    // A node that doesn't know a transaction the swap service has a row for only lags: retried, never refused.
    vi.mocked(checkSent).mockResolvedValue("unseen");
    vi.setSystemTime(NOW + 5 * 60_000);
    await expect(cancel(id)).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE", retryable: true });
    expect(buildCancel).not.toHaveBeenCalled();
    vi.mocked(checkSent).mockResolvedValue("ok");
    expect(await cancel(id)).toMatchObject({ status: "ready" });
  });

  it("stops waiting for a swap that never reached the hub at its deadline", async () => {
    const { id } = await prepare();
    vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "relaying" });
    expect(await cancel(id)).toMatchObject({ status: "not_cancellable", reason: "not_on_hub_yet" });
    vi.setSystemTime(DEADLINE);
    expect(await cancel(id)).toMatchObject({ status: "not_cancellable", reason: "too_late" });
    // Its own end still comes first.
    vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "solved", result: { dstIntentTxHash: HUB_TX } });
    expect(await cancel(id)).toMatchObject({ status: "not_cancellable", reason: "solved" });
  });

  it("builds no cancel from its deadline on: it will be refunded", async () => {
    const { id } = await prepare(FROM_HUB);
    const deadline = Number(FROM_HUB.intent.deadline) * 1000;
    vi.setSystemTime(deadline - 1);
    expect(await cancel(id)).toMatchObject({ status: "ready" });
    vi.setSystemTime(deadline);
    expect(await cancel(id)).toMatchObject({ status: "not_cancellable", reason: "too_late" });
  });

  it("retries a key refusal past the swap's send instead of asking for another key", async () => {
    const { id } = await prepare();
    vi.mocked(getSubmitTxStatus).mockRejectedValue(new ActionError("API_KEY_REQUIRED", "key"));
    await expect(cancel(id)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
  });

  it("refuses a cancel the swap service built for anything but the quote's intent", async () => {
    const { id } = await prepare();
    vi.mocked(buildCancel).mockResolvedValue({
      from: FROM_SPOKE.intent.srcAddress,
      to: `0x${"9".repeat(40)}`,
      value: "0",
      data: "0x",
    });
    await expect(cancel(id)).rejects.toMatchObject({ code: "SWAP_MISMATCH" });
    expect(buildCancel).toHaveBeenCalledWith("0xa4b1.arbitrum", FROM_SPOKE.intent);
  });

  it("returns the hub's cancel for a swap from Sonic without asking the swap service", async () => {
    const { id } = await prepare(FROM_HUB);
    const result = await cancel(id);
    expect(result).toMatchObject({ status: "ready" });
    expect(result.status === "ready" && result.steps).toHaveLength(1);
    expect(buildCancel).not.toHaveBeenCalled();
  });

  describe("with the sent cancel's hash", () => {
    it("reads a spoke's cancel on its chain, keeps it, relays it once, and builds no other", async () => {
      const { id } = await prepare();
      expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
      expect(checkSent).toHaveBeenCalledWith(expect.anything(), CANCEL_TX, "cancel", cancelPayload(FROM_SPOKE.intent));
      expect(relaySpokeTx).toHaveBeenCalledExactlyOnceWith(
        SODAX_SWAPS_BASE_URL,
        FROM_SPOKE.intent.srcChain,
        CANCEL_TX,
        undefined,
      );
      expect(await stored(id)).toMatchObject({ cancelTxHash: CANCEL_TX });
      expect(await cancel(id)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
      expect(relaySpokeTx).toHaveBeenCalledTimes(1);
      expect(cancelReads()).toHaveLength(1);
      expect(buildCancel).not.toHaveBeenCalled();
    });

    it("relays nothing for a cancel sent on the hub", async () => {
      const { id } = await prepare(FROM_HUB);
      expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "cancelling" });
      expect(checkSent).toHaveBeenCalledWith(expect.anything(), CANCEL_TX, "cancel", intentHash(FROM_HUB.intent));
      expect(relaySpokeTx).not.toHaveBeenCalled();
    });

    it("reports the swap cancelled once the swap service shows it", async () => {
      const { id } = await prepare();
      await cancel(id, CANCEL_TX);
      vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "failed", intentCancelled: true });
      expect(await cancel(id)).toMatchObject({ status: "cancelled", cancelTxHash: CANCEL_TX });
    });

    it("says a fill that beat the cancel", async () => {
      const { id } = await prepare();
      await cancel(id, CANCEL_TX);
      vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "solved" });
      expect(await cancel(id)).toMatchObject({ status: "not_cancellable", reason: "solved" });
    });

    it("refuses the swap's own transaction as its cancel, and keeps nothing", async () => {
      const { id } = await prepare();
      await expect(cancel(id, TX)).rejects.toMatchObject({
        code: "INVALID_TX_HASH",
        details: { field: "cancelTxHash", reason: "swap_tx" },
      });
      expect(checkSent).not.toHaveBeenCalled();
      expect(relaySpokeTx).not.toHaveBeenCalled();
      // Nothing was kept: the cancel's own hash is still taken.
      expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
    });

    it.each(["not_mined", "unseen"] as const)(
      "keeps nothing for a cancel that is %s, and asks for the same call again until the deadline",
      async sent => {
        const { id } = await prepare(FROM_HUB);
        chainShows(sent);
        await expect(cancel(id, CANCEL_TX)).rejects.toMatchObject({
          code: "CHAIN_UNAVAILABLE",
          retryable: true,
          details: { field: "cancelTxHash", reason: sent },
          explain: expect.stringContaining("another hash"),
        });
        expect(await stored(id)).not.toHaveProperty("cancelTxHash");
        expect(relaySpokeTx).not.toHaveBeenCalled();
        // The cost: with nothing kept, a call without the hash builds another cancel.
        expect(await cancel(id)).toMatchObject({ status: "ready" });
        vi.mocked(checkSent).mockClear();
        vi.setSystemTime(Number(FROM_HUB.intent.deadline) * 1000);
        expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "not_cancellable", reason: "too_late" });
        expect(cancelReads()).toHaveLength(0);
      },
    );

    it.each<[string, () => void]>([
      [
        "the swap service",
        () => vi.mocked(getSubmitTxStatus).mockRejectedValueOnce(new ActionError("UPSTREAM_UNAVAILABLE", "504")),
      ],
      [
        "the chain",
        () =>
          vi
            .mocked(checkSent)
            .mockResolvedValueOnce("ok")
            .mockRejectedValueOnce(new ActionError("CHAIN_UNAVAILABLE", "rpc")),
      ],
    ])("keeps nothing when %s fails on the call naming it", async (_name, fail) => {
      const { id } = await prepare();
      fail();
      await expect(cancel(id, CANCEL_TX)).rejects.toMatchObject({ retryable: true });
      expect(await stored(id)).not.toHaveProperty("cancelTxHash");
      expect(relaySpokeTx).not.toHaveBeenCalled();
      expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
    });

    it.each(["reverted", "no_log"] as const)("refuses a %s cancel and keeps nothing", async sent => {
      const { id } = await prepare(FROM_HUB);
      chainShows(sent);
      await expect(cancel(id, CANCEL_TX)).rejects.toMatchObject({
        code: "INVALID_TX_HASH",
        details: { field: "cancelTxHash", reason: sent },
        ...(sent === "reverted" && {
          recovery: { kind: "call", target: { tool: "same", change: { omit: ["cancelTxHash"] } } },
        }),
      });
      expect(await stored(id)).not.toHaveProperty("cancelTxHash");
      expect(relaySpokeTx).not.toHaveBeenCalled();
      expect(await cancel(id)).toMatchObject({ status: "ready" });
    });

    it("keeps nothing when the relay fails in a way that may pass: the same call reads and relays it again", async () => {
      const { id } = await prepare();
      vi.mocked(relaySpokeTx).mockRejectedValueOnce(new ActionError("UPSTREAM_UNAVAILABLE", "504"));
      await expect(cancel(id, CANCEL_TX)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
      expect(await stored(id)).not.toHaveProperty("cancelTxHash");
      expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
      expect(await stored(id)).toMatchObject({ cancelTxHash: CANCEL_TX });
      expect(relaySpokeTx).toHaveBeenCalledTimes(2);
      expect(cancelReads()).toHaveLength(2);
      expect(buildCancel).not.toHaveBeenCalled();
    });

    it("retries a key refusal of the relay past the cancel's send", async () => {
      const { id } = await prepare();
      vi.mocked(relaySpokeTx).mockRejectedValueOnce(new ActionError("API_KEY_REQUIRED", "key"));
      await expect(cancel(id, CANCEL_TX)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
    });

    it.each<[string, () => void]>([
      [
        "refuses",
        () => vi.mocked(relaySpokeTx).mockRejectedValue(new ActionError("SWAP_REJECTED", "400", { retryable: false })),
      ],
      ["doesn't take", () => vi.mocked(relaySpokeTx).mockResolvedValue(false)],
    ])("keeps nothing and retries when the relay %s the cancel: another can be named", async (_name, relay) => {
      const { id } = await prepare();
      relay();
      await expect(cancel(id, CANCEL_TX)).rejects.toMatchObject({
        code: "UPSTREAM_UNAVAILABLE",
        retryable: true,
        explain: expect.stringContaining("will be refunded"),
        details: { retryAfterSec: (DEADLINE - NOW) / 1000 },
      });
      expect(await stored(id)).not.toHaveProperty("cancelTxHash");
      vi.mocked(relaySpokeTx).mockResolvedValue(true);
      expect(await cancel(id, OTHER)).toMatchObject({ status: "cancelling", cancelTxHash: OTHER });
      expect(relaySpokeTx).toHaveBeenLastCalledWith(SODAX_SWAPS_BASE_URL, FROM_SPOKE.intent.srcChain, OTHER, undefined);
    });

    it("keeps the first cancel: another named after it is told of the one kept, unread", async () => {
      const { id } = await prepare();
      await cancel(id, CANCEL_TX);
      expect(await cancel(id, OTHER)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
      expect(checkSent).not.toHaveBeenCalledWith(expect.anything(), OTHER, expect.anything(), expect.anything());
      expect(relaySpokeTx).toHaveBeenCalledTimes(1);
    });

    it("keeps one of two cancels named at once: both are handed on, and the hub runs one", async () => {
      const { id } = await prepare();
      const [first, second] = await Promise.all([cancel(id, CANCEL_TX), cancel(id, OTHER)]);
      const kept = first.status === "cancelling" ? first.cancelTxHash : undefined;
      expect([CANCEL_TX, OTHER]).toContain(kept);
      expect(second).toMatchObject({ status: "cancelling", cancelTxHash: kept });
      expect(await stored(id)).toMatchObject({ cancelTxHash: kept });
      expect(relaySpokeTx).toHaveBeenCalledTimes(2);
    });

    it("hands a cancel to the relay once for calls made together", async () => {
      const { id } = await prepare();
      const [first, second] = await Promise.all([cancel(id, CANCEL_TX), cancel(id, CANCEL_TX)]);
      expect(first).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
      expect(second).toEqual(first);
      expect(relaySpokeTx).toHaveBeenCalledTimes(1);
    });

    it("keeps no cancel on a quote whose swap the hash shows is another's", async () => {
      const { id } = await prepare(FROM_HUB);
      vi.mocked(getSubmitTxStatus).mockResolvedValue({
        status: "failed",
        result: { dstIntentTxHash: HUB_TX, intent_hash: `0x${"e".repeat(64)}` },
      });
      await expect(cancel(id, CANCEL_TX)).rejects.toMatchObject({ details: { field: "txHash", reason: "other" } });
      expect(await stored(id)).not.toHaveProperty("cancelTxHash");
      // Shown by the swap's own transaction where the row names no intent.
      vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "failed", result: { dstIntentTxHash: HUB_TX } });
      chainShows("ok", "other");
      await expect(cancel(id, CANCEL_TX)).rejects.toMatchObject({ details: { field: "txHash", reason: "other" } });
      expect(await stored(id)).not.toHaveProperty("cancelTxHash");
    });
  });

  describe("from a chain other than an EVM one", () => {
    const [swap, wrong, right] = ["5", "4", "3"].map(digit => digit.repeat(64));
    const solana = (last: string) => "5".repeat(87) + last;
    const from = (quoteId: string, txHash: string, cancelTxHash?: string) =>
      asKey("sodax_a", () => cancelIntent(SWAP, { txHash, quoteId, ...(cancelTxHash && { cancelTxHash }) }));

    it("on a chain it can't read, keeps the hash named and hands it over", async () => {
      const { id } = await prepare(FROM_SPOKE, "stellar");
      // As the real check answers where it reads nothing.
      chainShows("ok");
      expect(await from(id, swap, right)).toMatchObject({ status: "cancelling", cancelTxHash: right });
      // Stellar's message carries its payload, so the relay is given none.
      expect(relaySpokeTx).toHaveBeenLastCalledWith(SODAX_SWAPS_BASE_URL, expect.any(String), right, undefined);
      expect(await from(id, swap, wrong)).toMatchObject({ status: "cancelling", cancelTxHash: right });
      expect(relaySpokeTx).toHaveBeenCalledTimes(1);
    });

    it("lets a corrected hash stand where the cancel's chain isn't read, until one is handed on", async () => {
      const { id } = await prepare(FROM_SPOKE, "stellar");
      chainShows("ok");
      vi.mocked(relaySpokeTx).mockResolvedValue(false);
      await expect(from(id, swap, wrong)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
      expect(await stored(id)).not.toHaveProperty("cancelTxHash");
      vi.mocked(relaySpokeTx).mockResolvedValue(true);
      expect(await from(id, swap, right)).toMatchObject({ status: "cancelling", cancelTxHash: right });
      expect(relaySpokeTx).toHaveBeenLastCalledWith(SODAX_SWAPS_BASE_URL, expect.any(String), right, undefined);
      // Handed on: it is only waited for, whatever is named after.
      expect(await from(id, swap, wrong)).toMatchObject({ status: "cancelling", cancelTxHash: right });
      expect(relaySpokeTx).toHaveBeenCalledTimes(2);
    });

    it("from Solana, hands the kept cancel to the relay with its relay data", async () => {
      const { id } = await prepare(FROM_SPOKE, "solana");
      expect(await from(id, solana("5"), solana("3"))).toMatchObject({ status: "cancelling" });
      expect(relaySpokeTx).toHaveBeenLastCalledWith(SODAX_SWAPS_BASE_URL, expect.any(String), solana("3"), {
        address: FROM_SPOKE.intent.creator,
        payload: cancelPayload(FROM_SPOKE.intent),
      });
    });

    it("from Solana, hands on no cancel the chain shows is another transaction", async () => {
      const { id } = await prepare(FROM_SPOKE, "solana");
      chainShows({ [solana("4")]: "other" });
      await expect(from(id, solana("5"), solana("4"))).rejects.toMatchObject({
        code: "INVALID_TX_HASH",
        details: { field: "cancelTxHash" },
      });
      expect(relaySpokeTx).not.toHaveBeenCalled();
    });
  });

  it("is retried before the deadline, and answers too_late from it, a cancel kept or not", async () => {
    const down = () => vi.mocked(getSubmitTxStatus).mockRejectedValue(new ActionError("UPSTREAM_UNAVAILABLE", "504"));
    const { id } = await prepare();
    const { id: keptId } = await prepare();
    await cancel(keptId, CANCEL_TX);
    down();
    for (const quoteId of [id, keptId]) {
      vi.setSystemTime(DEADLINE - 1);
      await expect(cancel(quoteId)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
      vi.setSystemTime(DEADLINE);
      expect(await cancel(quoteId)).toMatchObject({ status: "not_cancellable", reason: "too_late" });
    }
  });
});
