import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SODAX_LEVERAGE_BASE_URL } from "../../constants.js";
import { runWithRequestContext } from "../requestContext.js";
import { ActionError } from "../shared/errors.js";
import { clearSubmitMemo } from "../shared/follow.js";
import { createdIntentIn } from "../shared/hubTx.js";
import { getSubmitTxStatus, relaySpokeTx, submitTx } from "../shared/intent/api.js";
import { cancelIntent } from "../shared/intent/cancel.js";
import { sourceOf } from "../shared/intent/records.js";
import { INTENT_GRACE_MS, INTENT_KEEP_MS } from "../shared/intent/state.js";
import { trackIntent } from "../shared/intent/track.js";
import type { BuiltIntent } from "../shared/intent/types.js";
import { MemoryRecordBackend } from "../shared/recordStore.js";
import { checkSent } from "../shared/sentTx.js";
import { decodeSendMessage } from "../shared/sourceTx.js";
import type { EvmStep } from "../shared/sources/types.js";
import { initSodax, intentHash } from "../sodax.js";
import { LEVERAGE, leverageRecords } from "./flow.js";

vi.mock("../shared/intent/api.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../shared/intent/api.js")>()),
  getSubmitTxStatus: vi.fn(),
  submitTx: vi.fn(),
  relaySpokeTx: vi.fn(),
}));
vi.mock("../shared/sentTx.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../shared/sentTx.js")>()),
  checkSent: vi.fn(),
}));

vi.mock("../shared/hubTx.js");

await initSodax();

// An intent from Arbitrum, recorded: its cancel is built the same whatever it buys.
const BUILT: BuiltIntent = JSON.parse(
  readFileSync(new URL("../shared/__fixtures__/built-intent-eth.json", import.meta.url), "utf8"),
);
const TX = `0x${"a".repeat(64)}`;
const ARBITRUM = "0xa4b1.arbitrum";

const asKey = <T>(fn: () => T) => runWithRequestContext({ apiKey: "sodax_a" }, fn);
const prepare = (operation: "deposit" | "withdraw") =>
  asKey(() =>
    leverageRecords.put(
      {
        srcChainKey: ARBITRUM,
        dstChainKey: operation === "deposit" ? "sonic" : "0x2105.base",
        srcAddress: BUILT.intent.srcAddress,
        intent: BUILT.intent,
        relayData: BUILT.relayData,
        minimumReceived: { amount: "1", symbol: "USDC", chainName: "Base" },
        operation,
        vault: `0x${"9".repeat(40)}`,
      },
      Number(BUILT.intent.deadline) * 1000 + INTENT_KEEP_MS,
    ),
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Number(BUILT.intent.deadline) * 1000 - 10 * 60_000);
  leverageRecords.use(new MemoryRecordBackend());
  vi.mocked(getSubmitTxStatus).mockResolvedValue(null);
  vi.mocked(submitTx).mockResolvedValue("inserted");
  vi.mocked(relaySpokeTx).mockResolvedValue(true);
  clearSubmitMemo();
  vi.mocked(checkSent).mockResolvedValue("ok");
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("the leverage flow", () => {
  it("submits a sent deposit to the leverage-yield API, which runs it as the swap service does", async () => {
    const { id } = await prepare("deposit");
    await asKey(() => trackIntent(LEVERAGE, { txHash: TX, quoteId: id }));
    expect(getSubmitTxStatus).toHaveBeenCalledWith(SODAX_LEVERAGE_BASE_URL, TX, ARBITRUM);
    expect(vi.mocked(submitTx).mock.calls[0][0]).toBe(SODAX_LEVERAGE_BASE_URL);
  });

  it("says a withdrawal's cancel isn't served, and a deposit's is", async () => {
    const [deposit, withdraw] = [await prepare("deposit"), await prepare("withdraw")];
    const tracked = (id: string) => asKey(() => trackIntent(LEVERAGE, { txHash: TX, quoteId: id }));
    expect(await tracked(withdraw.id)).toMatchObject({ cancellable: false });
    expect(await tracked(deposit.id)).not.toHaveProperty("cancellable");
  });

  it("follows a withdrawal that fails on the hub to its refund, then to the stall alert", async () => {
    const { id } = await prepare("withdraw");
    vi.mocked(getSubmitTxStatus).mockResolvedValue({
      status: "failed",
      result: { dstIntentTxHash: `0x${"1".repeat(64)}`, intent_hash: intentHash(BUILT.intent) },
    } as never);
    vi.mocked(createdIntentIn).mockResolvedValue(true);
    const tracked = () => asKey(() => trackIntent(LEVERAGE, { txHash: TX, quoteId: id }));
    expect(await tracked()).toMatchObject({ status: "in_progress", stage: "refunding" });
    vi.setSystemTime(Number(BUILT.intent.deadline) * 1000 + INTENT_GRACE_MS);
    expect(await tracked()).toMatchObject({ status: "needs_support", reason: "stalled" });
  });

  it.each([
    ["to build", undefined],
    ["already sent", `0x${"b".repeat(64)}`],
  ])(
    "refuses a withdrawal's cancel %s with UNSUPPORTED_SOURCE, reading, keeping and relaying nothing",
    async (_what, cancelTxHash) => {
      const { id } = await prepare("withdraw");
      await expect(
        asKey(() => cancelIntent(LEVERAGE, { txHash: TX, quoteId: id, cancelTxHash })),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_SOURCE",
        explain: expect.stringContaining("refunded after its deadline"),
      });
      expect(getSubmitTxStatus).not.toHaveBeenCalled();
      expect(submitTx).not.toHaveBeenCalled();
      expect(relaySpokeTx).not.toHaveBeenCalled();
      expect(await asKey(() => leverageRecords.get(id))).not.toHaveProperty("cancelTxHash");
    },
  );

  // What the swap service answers for a transaction whose intent it won't take: past the deadline, an expired one.
  const refused = () =>
    vi.mocked(submitTx).mockRejectedValue(new ActionError("SWAP_REJECTED", "No.", { details: { reason: "rejected" } }));

  // A withdraw's message is relayed too: left unrelayed it could still be, later, and its intent filled.
  it.each(["deposit", "withdraw"] as const)(
    "relays a spoke %s first tracked after its deadline, refused by the service, for its refund",
    async operation => {
      const { id } = await prepare(operation);
      vi.setSystemTime(Number(BUILT.intent.deadline) * 1000 + 60_000);
      refused();
      const result = await asKey(() => trackIntent(LEVERAGE, { txHash: TX, quoteId: id }));
      expect(result).toMatchObject({ status: "failed", funds: "returning", operation });
      expect(relaySpokeTx).toHaveBeenCalledWith(SODAX_LEVERAGE_BASE_URL, expect.any(String), TX, undefined);
      // Kept in the vault records: the next call doesn't relay it again.
      vi.mocked(relaySpokeTx).mockResolvedValue(false);
      const again = await asKey(() => trackIntent(LEVERAGE, { txHash: TX, quoteId: id }));
      expect(again).toMatchObject({ status: "failed", funds: "returning" });
      expect(relaySpokeTx).toHaveBeenCalledTimes(1);
    },
  );

  it("relays nothing for a deposit the service refuses before its deadline: a person looks", async () => {
    const { id } = await prepare("deposit");
    refused();
    const result = await asKey(() => trackIntent(LEVERAGE, { txHash: TX, quoteId: id }));
    expect(result).toMatchObject({ status: "needs_support", reason: "submit_refused" });
    expect(relaySpokeTx).not.toHaveBeenCalled();
  });

  it("builds a deposit's cancel as the signer's message to its hub wallet", async () => {
    const { id } = await prepare("deposit");
    const record = await asKey(() => leverageRecords.get(id));
    if (!record || record === "key_mismatch") throw new Error("no record");
    const step = (await LEVERAGE.cancelStep(sourceOf(record), record)) as EvmStep;
    expect(step).toMatchObject({ kind: "cancel", chainId: 42161, tx: { value: "0x0" } });
    expect(decodeSendMessage(step.tx.data)?.dstAddress.toLowerCase()).toBe(BUILT.intent.creator.toLowerCase());
  });

  it("refuses a withdraw's cancel, saying its shares come back after the deadline", async () => {
    const { id } = await prepare("withdraw");
    const record = await asKey(() => leverageRecords.get(id));
    if (!record || record === "key_mismatch") throw new Error("no record");
    await expect(LEVERAGE.cancelStep(sourceOf(record), record)).rejects.toMatchObject({
      code: "UNSUPPORTED_SOURCE",
      explain: expect.stringContaining("its shares go back to the user's SODAX account"),
    });
  });

  // The deposit step signed twice: the hub ran the second deposit, but the quote's intent is the first's, still open.
  describe("a second deposit under one quote", () => {
    const HUB_TX = `0x${"1".repeat(64)}`;
    const SECOND = `0x${"b".repeat(64)}`;
    const failed = { status: "failed", result: { dstIntentTxHash: HUB_TX, intent_hash: intentHash(BUILT.intent) } };

    it("offers a cancel only for the deposit that created the intent on the hub, else hands it to a person", async () => {
      const { id } = await prepare("deposit");
      vi.mocked(getSubmitTxStatus).mockResolvedValue(failed as never);
      const tracked = (txHash: string) => asKey(() => trackIntent(LEVERAGE, { txHash, quoteId: id }));
      expect(await tracked(TX)).toMatchObject({ status: "failed", funds: "cancel_to_recover" });
      expect(createdIntentIn).toHaveBeenCalledWith(HUB_TX, intentHash(BUILT.intent));
      vi.mocked(createdIntentIn).mockResolvedValue(false);
      expect(await tracked(SECOND)).toMatchObject({ status: "needs_support", reason: "held_on_hub" });
    });

    it("builds no cancel for it: that cancel would undo the vault swap the first deposit made", async () => {
      const { id } = await prepare("deposit");
      vi.mocked(getSubmitTxStatus).mockResolvedValue({
        status: "posted_execution",
        result: { dstIntentTxHash: HUB_TX },
      });
      vi.mocked(createdIntentIn).mockResolvedValue(false);
      const cancel = () => asKey(() => cancelIntent(LEVERAGE, { txHash: SECOND, quoteId: id }));
      expect(await cancel()).toMatchObject({ status: "not_cancellable", reason: "not_on_hub_yet" });
      vi.mocked(createdIntentIn).mockResolvedValue(true);
      expect(await cancel()).toMatchObject({ status: "ready" });
    });

    it("refuses a vault swap in a batch of transfers as the swap service's refusal", async () => {
      const { id } = await prepare("deposit");
      vi.mocked(getSubmitTxStatus).mockResolvedValue({
        status: "posted_execution",
        result: { dstIntentTxHash: HUB_TX },
      });
      vi.mocked(checkSent).mockResolvedValue("multiple");
      await expect(asKey(() => cancelIntent(LEVERAGE, { txHash: TX, quoteId: id }))).rejects.toMatchObject({
        code: "SWAP_REJECTED",
      });
    });
  });
});
