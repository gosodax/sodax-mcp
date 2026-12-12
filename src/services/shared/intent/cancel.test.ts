import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SODAX_SWAPS_BASE_URL } from "../../../constants.js";
import { runWithRequestContext } from "../../requestContext.js";
import { cancelPayload, intentHash } from "../../sodax.js";
import { initSodax } from "../../sodax.js";
import { SWAP, swapRecords } from "../../swap/flow.js";
import { buildCancel } from "../../swap/swapsApi.js";
import { ActionError } from "../errors.js";
import { clearSubmitMemo } from "../follow.js";
import { createdIntentIn } from "../hubTx.js";
import { MemoryRecordBackend } from "../recordStore.js";
import { type SentTx, checkSent } from "../sentTx.js";
import { getSubmitTxStatus, relaySpokeTx } from "./api.js";
import { cancelIntent } from "./cancel.js";
import { CANCEL_WAIT_MS, INTENT_KEEP_MS } from "./state.js";
import type { BuiltIntent, SubmitTxStatus } from "./types.js";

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

vi.mock("../hubTx.js", () => ({
  hookFailedIn: vi.fn(),
  createdIntentIn: vi.fn(),
  clearHubReceipts: () => undefined,
}));

await initSodax();

const recorded = (name: string): BuiltIntent =>
  JSON.parse(readFileSync(new URL(`../__fixtures__/${name}`, import.meta.url), "utf8"));
const FROM_SPOKE = recorded("built-intent-eth.json");
const FROM_HUB = recorded("built-intent-sonic.json");
const NOW = Number(FROM_SPOKE.intent.deadline) * 1000 - 10 * 60_000;
const TX = `0x${"a".repeat(64)}`;
const CANCEL_TX = `0x${"c".repeat(64)}`;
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

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  swapRecords.use(new MemoryRecordBackend());
  clearSubmitMemo();
  vi.mocked(getSubmitTxStatus).mockResolvedValue(ON_HUB);
  vi.mocked(relaySpokeTx).mockResolvedValue(true);
  vi.mocked(checkSent).mockResolvedValue("ok");
  vi.mocked(createdIntentIn).mockReset().mockResolvedValue(true);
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
    await expect(cancel(id)).rejects.toMatchObject({ code: "SWAP_REJECTED", retryable: false });
    expect(createdIntentIn).toHaveBeenCalledWith(HUB_TX, intentHash(FROM_SPOKE.intent));
    expect(buildCancel).not.toHaveBeenCalled();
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

  it("builds no cancel for a swap in a batch of transfers, though its row names this quote's intent", async () => {
    const { id } = await prepare();
    vi.mocked(getSubmitTxStatus).mockResolvedValue({
      status: "failed",
      result: { dstIntentTxHash: HUB_TX, intent_hash: intentHash(FROM_SPOKE.intent) },
    });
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

  it("stops waiting for a swap that never reached the hub once it is no longer followed", async () => {
    const { id } = await prepare();
    vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "relaying" });
    expect(await cancel(id)).toMatchObject({ status: "not_cancellable", reason: "not_on_hub_yet" });
    vi.setSystemTime(Number(FROM_SPOKE.intent.deadline) * 1000 + 30 * 60_000);
    expect(await cancel(id)).toMatchObject({ status: "not_cancellable", reason: "too_late" });
    // Its own end still comes first.
    vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "solved", result: { dstIntentTxHash: HUB_TX } });
    expect(await cancel(id)).toMatchObject({ status: "not_cancellable", reason: "solved" });
  });

  it("builds no cancel once the swap is no longer followed: the quote wouldn't outlive the wait for it", async () => {
    const { id } = await prepare(FROM_HUB);
    vi.setSystemTime(Number(FROM_HUB.intent.deadline) * 1000 + 30 * 60_000);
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
    it("relays a spoke's cancel once, keeps it, and reports it on its way", async () => {
      const { id } = await prepare();
      expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
      expect(checkSent).toHaveBeenCalledWith(expect.anything(), CANCEL_TX, "cancel", cancelPayload(FROM_SPOKE.intent));
      expect(relaySpokeTx).toHaveBeenCalledExactlyOnceWith(
        SODAX_SWAPS_BASE_URL,
        FROM_SPOKE.intent.srcChain,
        CANCEL_TX,
        undefined,
      );
      expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "cancelling" });
      expect(await cancel(id)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
      expect(relaySpokeTx).toHaveBeenCalledTimes(1);
      expect(buildCancel).not.toHaveBeenCalled();
    });

    it("relays nothing for a cancel sent on the hub", async () => {
      const { id } = await prepare(FROM_HUB);
      expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "cancelling" });
      expect(relaySpokeTx).not.toHaveBeenCalled();
    });

    it("reports the swap cancelled once the swap service shows it", async () => {
      const { id } = await prepare();
      await cancel(id, CANCEL_TX);
      vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "failed", intentCancelled: true });
      expect(await cancel(id)).toMatchObject({ status: "cancelled", cancelTxHash: CANCEL_TX });
    });

    it("hands it to a person ten minutes on, and builds no other cancel", async () => {
      const { id } = await prepare();
      await cancel(id, CANCEL_TX);
      vi.setSystemTime(NOW + CANCEL_WAIT_MS);
      expect(await cancel(id)).toMatchObject({ status: "cancel_unconfirmed", cancelTxHash: CANCEL_TX });
      expect(await cancel(id, `0x${"d".repeat(64)}`)).toMatchObject({ cancelTxHash: CANCEL_TX });
      expect(buildCancel).not.toHaveBeenCalled();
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

    it("keeps a cancel its node still doesn't know two minutes on, and hands it to a person at the cancel's wait", async () => {
      const { id } = await prepare(FROM_HUB);
      chainShows("unseen");
      expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "cancelling" });
      // A node that doesn't see it doesn't prove it won't land: no other cancel is offered.
      vi.setSystemTime(NOW + 2 * 60_000);
      expect(await cancel(id)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
      vi.setSystemTime(NOW + CANCEL_WAIT_MS);
      expect(await cancel(id)).toMatchObject({ status: "cancel_unconfirmed", cancelTxHash: CANCEL_TX });
      expect(buildCancel).not.toHaveBeenCalled();
    });

    it.each<[string, () => void]>([
      [
        "the swap service",
        () => vi.mocked(getSubmitTxStatus).mockRejectedValueOnce(new ActionError("UPSTREAM_UNAVAILABLE", "504")),
      ],
      ["the chain", () => vi.mocked(checkSent).mockRejectedValueOnce(new ActionError("CHAIN_UNAVAILABLE", "rpc"))],
    ])(
      "keeps the cancel named when %s fails on that first call, and follows it on a call without it",
      async (_name, fail) => {
        const { id } = await prepare();
        fail();
        await expect(cancel(id, CANCEL_TX)).rejects.toMatchObject({ retryable: true });
        expect(await cancel(id)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
        expect(relaySpokeTx).toHaveBeenCalledExactlyOnceWith(
          SODAX_SWAPS_BASE_URL,
          FROM_SPOKE.intent.srcChain,
          CANCEL_TX,
          undefined,
        );
        expect(buildCancel).not.toHaveBeenCalled();
      },
    );

    it.each(["not_mined", "unseen"] as const)(
      "keeps a cancel that is %s, so a call without its hash follows it and builds no other",
      async sent => {
        const { id } = await prepare();
        chainShows(sent);
        expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
        expect(await cancel(id)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
        expect(relaySpokeTx).not.toHaveBeenCalled();
        chainShows("ok");
        expect(await cancel(id, `0x${"d".repeat(64)}`)).toMatchObject({ cancelTxHash: CANCEL_TX });
        expect(checkSent).toHaveBeenLastCalledWith(expect.anything(), CANCEL_TX, "cancel", expect.any(String));
        expect(relaySpokeTx).toHaveBeenCalledExactlyOnceWith(
          SODAX_SWAPS_BASE_URL,
          FROM_SPOKE.intent.srcChain,
          CANCEL_TX,
          undefined,
        );
        expect(await cancel(id)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
        expect(relaySpokeTx).toHaveBeenCalledTimes(1);
        expect(buildCancel).not.toHaveBeenCalled();
      },
    );

    it("drops a kept cancel that then reverts, so another can be built", async () => {
      const { id } = await prepare(FROM_HUB);
      chainShows("not_mined");
      await cancel(id, CANCEL_TX);
      chainShows("reverted");
      await expect(cancel(id)).rejects.toMatchObject({ details: { field: "cancelTxHash", reason: "reverted" } });
      expect(await cancel(id)).toMatchObject({ status: "ready" });
    });

    it("waits for a kept cancel that isn't mined only as long as for any other", async () => {
      const { id } = await prepare();
      chainShows("not_mined");
      await cancel(id, CANCEL_TX);
      vi.setSystemTime(NOW + CANCEL_WAIT_MS);
      expect(await cancel(id)).toMatchObject({ status: "cancel_unconfirmed", cancelTxHash: CANCEL_TX });
    });

    it.each(["reverted", "no_log"] as const)("refuses a %s cancel and keeps nothing", async sent => {
      const { id } = await prepare();
      chainShows(sent);
      await expect(cancel(id, CANCEL_TX)).rejects.toMatchObject({
        code: "INVALID_TX_HASH",
        details: { field: "cancelTxHash", reason: sent },
      });
      expect(relaySpokeTx).not.toHaveBeenCalled();
    });

    it("keeps the cancel when the relay doesn't take it, and relays it again on a call without its hash", async () => {
      const { id } = await prepare();
      vi.mocked(relaySpokeTx).mockResolvedValue(false);
      await expect(cancel(id, CANCEL_TX)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
      vi.mocked(relaySpokeTx).mockRejectedValue(new ActionError("RATE_LIMITED", "later"));
      await expect(cancel(id)).rejects.toMatchObject({ code: "RATE_LIMITED" });
      vi.mocked(relaySpokeTx).mockResolvedValue(true);
      expect(await cancel(id)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
      await cancel(id);
      expect(relaySpokeTx).toHaveBeenCalledTimes(3);
      expect(buildCancel).not.toHaveBeenCalled();
    });
  });

  describe("another cancel named while one is kept", () => {
    const TYPO = `0x${"e".repeat(64)}`;

    it("takes the place of one not seen to land, once its own transaction shows it is this swap's cancel", async () => {
      const { id } = await prepare();
      chainShows({ [CANCEL_TX]: "ok" });
      await cancel(id, TYPO);
      expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
      expect(relaySpokeTx).toHaveBeenCalledExactlyOnceWith(
        SODAX_SWAPS_BASE_URL,
        FROM_SPOKE.intent.srcChain,
        CANCEL_TX,
        undefined,
      );
      expect(await cancel(id)).toMatchObject({ cancelTxHash: CANCEL_TX });
      expect(relaySpokeTx).toHaveBeenCalledTimes(1);
    });

    it("never takes the place of the one kept while neither is seen to land", async () => {
      const { id } = await prepare();
      chainShows({});
      await cancel(id, TYPO);
      expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "cancelling", cancelTxHash: TYPO });
      expect(relaySpokeTx).not.toHaveBeenCalled();
    });

    it("takes the place of one its node doesn't know, once its own node has it, and is relayed when it ran", async () => {
      const { id } = await prepare();
      chainShows({ [CANCEL_TX]: "not_mined" });
      await cancel(id, TYPO);
      expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
      expect(relaySpokeTx).not.toHaveBeenCalled();
      chainShows({ [CANCEL_TX]: "ok" });
      expect(await cancel(id)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
      expect(relaySpokeTx).toHaveBeenCalledExactlyOnceWith(
        SODAX_SWAPS_BASE_URL,
        FROM_SPOKE.intent.srcChain,
        CANCEL_TX,
        undefined,
      );
    });

    it("never takes the place of one its node has, before it ran", async () => {
      const { id } = await prepare();
      const SECOND = `0x${"d".repeat(64)}`;
      chainShows({ [CANCEL_TX]: "not_mined", [SECOND]: "not_mined" });
      await cancel(id, CANCEL_TX);
      expect(await cancel(id, SECOND)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
    });

    it("is taken in the place of one that shows it isn't this swap's cancel, and no other cancel is built", async () => {
      const { id } = await prepare();
      chainShows({ [TYPO]: "unseen" });
      await cancel(id, TYPO);
      chainShows({ [TYPO]: "reverted", [CANCEL_TX]: "ok" });
      expect(await cancel(id, CANCEL_TX)).toMatchObject({ status: "cancelling", cancelTxHash: CANCEL_TX });
      expect(relaySpokeTx).toHaveBeenCalledExactlyOnceWith(
        SODAX_SWAPS_BASE_URL,
        FROM_SPOKE.intent.srcChain,
        CANCEL_TX,
        undefined,
      );
      expect(buildCancel).not.toHaveBeenCalled();
    });
  });

  it("hands a cancel the relay refuses on again, and to a person at the cancel's wait", async () => {
    const { id } = await prepare();
    chainShows("ok");
    vi.mocked(relaySpokeTx).mockRejectedValue(new ActionError("SWAP_REJECTED", "400", { retryable: false }));
    await expect(cancel(id, CANCEL_TX)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
    vi.setSystemTime(NOW + CANCEL_WAIT_MS);
    expect(await cancel(id)).toMatchObject({ status: "cancel_unconfirmed", cancelTxHash: CANCEL_TX });
    expect(relaySpokeTx).toHaveBeenCalledTimes(2);
  });

  it("lets a corrected hash stand where the cancel's chain isn't read, until one is handed on", async () => {
    const [swap, wrong, right] = ["5", "4", "3"].map(digit => digit.repeat(64));
    const { id } = await prepare(FROM_SPOKE, "stellar");
    const from = (cancelTxHash?: string) =>
      asKey("sodax_a", () => cancelIntent(SWAP, { txHash: swap, quoteId: id, ...(cancelTxHash && { cancelTxHash }) }));
    chainShows("ok");
    vi.mocked(relaySpokeTx).mockResolvedValue(false);
    await expect(from(wrong)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    vi.mocked(relaySpokeTx).mockResolvedValue(true);
    expect(await from(right)).toMatchObject({ status: "cancelling", cancelTxHash: right });
    // Stellar's message carries its payload, so the relay is given none.
    expect(relaySpokeTx).toHaveBeenLastCalledWith(SODAX_SWAPS_BASE_URL, expect.any(String), right, undefined);
    // Handed on: it is only waited for, whatever is named after.
    expect(await from(wrong)).toMatchObject({ status: "cancelling", cancelTxHash: right });
    expect(relaySpokeTx).toHaveBeenCalledTimes(2);
  });

  it("from Solana, where the cancel is read, drops a kept hash only once shown wrong, as on an EVM chain", async () => {
    const [swap, wrong, right] = ["5", "4", "3"].map(last => "5".repeat(87) + last);
    const { id } = await prepare(FROM_SPOKE, "solana");
    const from = (cancelTxHash?: string) =>
      asKey("sodax_a", () => cancelIntent(SWAP, { txHash: swap, quoteId: id, ...(cancelTxHash && { cancelTxHash }) }));
    // Shown to be this swap's cancel, the kept one is handed on whatever is named after it.
    chainShows({ [wrong]: "ok", [right]: "ok" });
    vi.mocked(relaySpokeTx).mockResolvedValue(false);
    await expect(from(wrong)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    vi.mocked(relaySpokeTx).mockResolvedValue(true);
    expect(await from(right)).toMatchObject({ status: "cancelling", cancelTxHash: wrong });
    expect(relaySpokeTx).toHaveBeenLastCalledWith(SODAX_SWAPS_BASE_URL, expect.any(String), wrong, expect.anything());
  });

  it("from Solana, hands on no cancel the chain shows is another transaction", async () => {
    const [swap, other] = ["5", "4"].map(last => "5".repeat(87) + last);
    const { id } = await prepare(FROM_SPOKE, "solana");
    chainShows({ [other]: "other" });
    const sent = asKey("sodax_a", () => cancelIntent(SWAP, { txHash: swap, quoteId: id, cancelTxHash: other }));
    await expect(sent).rejects.toMatchObject({ code: "INVALID_TX_HASH", details: { field: "cancelTxHash" } });
    expect(relaySpokeTx).not.toHaveBeenCalled();
  });

  it("hands a cancel to the relay once for calls made together", async () => {
    const { id } = await prepare();
    chainShows("ok");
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
    expect(await asKey("sodax_a", () => swapRecords.get(id))).not.toHaveProperty("cancelTxHash");
    // Shown by the swap's own transaction where the row names no intent.
    vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "failed", result: { dstIntentTxHash: HUB_TX } });
    chainShows("ok", "other");
    await expect(cancel(id, CANCEL_TX)).rejects.toMatchObject({ details: { field: "txHash", reason: "other" } });
    expect(await asKey("sodax_a", () => swapRecords.get(id))).not.toHaveProperty("cancelTxHash");
  });

  describe("a failure that would be retried", () => {
    const down = () => vi.mocked(getSubmitTxStatus).mockRejectedValue(new ActionError("UPSTREAM_UNAVAILABLE", "504"));

    it("is retried while a sent cancel is waited for, then hands it to a person", async () => {
      const { id } = await prepare();
      await cancel(id, CANCEL_TX);
      down();
      await expect(cancel(id)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
      vi.setSystemTime(NOW + CANCEL_WAIT_MS);
      expect(await cancel(id)).toMatchObject({ status: "cancel_unconfirmed", cancelTxHash: CANCEL_TX });
    });

    it("ends as too late with no cancel sent, once the swap is no longer followed", async () => {
      const { id } = await prepare();
      down();
      await expect(cancel(id)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
      vi.setSystemTime(Number(FROM_SPOKE.intent.deadline) * 1000 + 30 * 60_000);
      expect(await cancel(id)).toMatchObject({ status: "not_cancellable", reason: "too_late" });
    });
  });
});
