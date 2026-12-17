import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SODAX_SWAPS_BASE_URL } from "../../../constants.js";
import { postToDiscord } from "../../discord.js";
import { runWithRequestContext } from "../../requestContext.js";
import { intentChainId, intentHash } from "../../sodax.js";
import { initSodax } from "../../sodax.js";
import { SWAP, swapRecords } from "../../swap/flow.js";
import { clearAlerts } from "../alerts.js";
import { ActionError } from "../errors.js";
import { clearSubmitMemo } from "../follow.js";
import { createdIntentIn } from "../hubTx.js";
import { MemoryRecordBackend } from "../recordStore.js";
import { checkSent } from "../sentTx.js";
import { getSolvedPacket, getSubmitTxStatus, relaySpokeTx, submitTx } from "./api.js";
import type { IntentRecord } from "./records.js";
import { INTENT_GRACE_MS, INTENT_KEEP_MS } from "./state.js";
import { trackIntent } from "./track.js";
import type { BuiltIntent } from "./types.js";

// Discord takes every alert.
vi.mock("../../discord.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../../discord.js")>()),
  postToDiscord: vi.fn(async () => true),
}));

vi.mock("./api.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./api.js")>()),
  getSubmitTxStatus: vi.fn(),
  submitTx: vi.fn(),
  relaySpokeTx: vi.fn(),
  getSolvedPacket: vi.fn(),
}));
vi.mock("../sentTx.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../sentTx.js")>()),
  checkSent: vi.fn(),
}));

vi.mock("../hubTx.js");

await initSodax();

const recorded = (name: string): BuiltIntent =>
  JSON.parse(readFileSync(new URL(`../__fixtures__/${name}`, import.meta.url), "utf8"));
// Arbitrum to Base, and Sonic to Base.
const FROM_SPOKE = recorded("built-intent-eth.json");
const FROM_HUB = recorded("built-intent-sonic.json");
const DEADLINE = Number(FROM_SPOKE.intent.deadline) * 1000;
const NOW = DEADLINE - 10 * 60_000;
const TX = `0x${"a".repeat(64)}`;
const HUB_TX = `0x${"1".repeat(64)}`;
const FILL = `0x${"2".repeat(64)}`;
const BASE_RELAY_ID = "30";
const MINIMUM = { amount: "1", symbol: "USDC", chainName: "Base" };

const asKey = <T>(apiKey: string, fn: () => T) => runWithRequestContext({ apiKey }, fn);
const prepare = (built = FROM_SPOKE, over: Partial<IntentRecord> = {}) =>
  asKey("sodax_a", () =>
    swapRecords.put(
      {
        srcChainKey: built === FROM_HUB ? "sonic" : "0xa4b1.arbitrum",
        dstChainKey: "0x2105.base",
        srcAddress: built.intent.srcAddress,
        intent: built.intent,
        relayData: built.relayData,
        minimumReceived: MINIMUM,
        ...over,
      },
      Number(built.intent.deadline) * 1000 + INTENT_KEEP_MS,
    ),
  );
const track = (quoteId: string, txHash = TX, apiKey = "sodax_a") =>
  asKey(apiKey, () => trackIntent(SWAP, { txHash, quoteId }));
const refused = (reason = "rejected") => new ActionError("SWAP_REJECTED", "refused", { details: { reason } });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  swapRecords.use(new MemoryRecordBackend());
  clearSubmitMemo();
  clearAlerts();
  vi.mocked(getSubmitTxStatus).mockResolvedValue(null);
  vi.mocked(submitTx).mockResolvedValue("inserted");
  vi.mocked(relaySpokeTx).mockResolvedValue(true);
  vi.mocked(getSolvedPacket).mockRejectedValue(new ActionError("UPSTREAM_UNAVAILABLE", "504"));
  vi.mocked(checkSent).mockResolvedValue("ok");
});
afterEach(() => vi.useRealTimers());

describe("trackIntent", () => {
  it("submits the transaction with the intent and relay payload kept at prepare", async () => {
    const { id } = await prepare();
    const result = await track(id, TX.toUpperCase().replace("0X", "0x"));
    expect(result).toMatchObject({ status: "pending", reason: "queued", txHash: TX, quoteId: id });
    expect(result.chain?.key).toBe("0xa4b1.arbitrum");
    expect(result.minimumReceived).toEqual(MINIMUM);
    expect(submitTx).toHaveBeenCalledExactlyOnceWith(SODAX_SWAPS_BASE_URL, {
      txHash: TX,
      srcChainKey: "0xa4b1.arbitrum",
      walletAddress: FROM_SPOKE.intent.srcAddress,
      intent: FROM_SPOKE.intent,
      relayData: FROM_SPOKE.relayData.payload,
    });
  });

  it("reports the swap service's row once it has one, and submits nothing more", async () => {
    const { id } = await prepare();
    vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "posted_execution", result: { dstIntentTxHash: HUB_TX } });
    expect(await track(id)).toMatchObject({ status: "in_progress", stage: "posted_execution", hubTxHash: HUB_TX });
    expect(getSubmitTxStatus).toHaveBeenCalledWith(SODAX_SWAPS_BASE_URL, TX, "0xa4b1.arbitrum");
    expect(submitTx).not.toHaveBeenCalled();
    // The row doesn't say whose it is yet: the deposit's own message does, by the quote's relay payload.
    expect(checkSent).toHaveBeenCalledExactlyOnceWith(expect.anything(), TX, "swap", FROM_SPOKE.relayData.payload);
  });

  it("answers not_found for a quote that isn't here, reading and submitting nothing", async () => {
    const result = await track("00000000-0000-4000-8000-000000000000");
    expect(result).toEqual({ status: "not_found", txHash: TX, quoteId: "00000000-0000-4000-8000-000000000000" });
    expect(getSubmitTxStatus).not.toHaveBeenCalled();
    expect(submitTx).not.toHaveBeenCalled();
  });

  it("lets only the key that prepared a quote track it", async () => {
    const { id } = await prepare();
    await expect(track(id, TX, "sodax_b")).rejects.toMatchObject({ code: "QUOTE_KEY_MISMATCH" });
    expect(getSubmitTxStatus).not.toHaveBeenCalled();
    expect(submitTx).not.toHaveBeenCalled();
  });

  it("refuses a hash that can't be its source chain's before anything is read", async () => {
    const { id } = await prepare();
    await expect(track(id, "0x1234")).rejects.toMatchObject({ code: "INVALID_TX_HASH" });
    expect(getSubmitTxStatus).not.toHaveBeenCalled();
  });

  it("hands a submit refused before the deadline to a person: no relay would help", async () => {
    const { id } = await prepare();
    vi.mocked(submitTx).mockRejectedValue(refused());
    expect(await track(id)).toMatchObject({ status: "needs_support", reason: "submit_refused" });
    expect(postToDiscord).toHaveBeenCalled();
    expect(relaySpokeTx).not.toHaveBeenCalled();
  });

  it("hands a transaction the service holds with other data to a person", async () => {
    const { id } = await prepare();
    vi.mocked(submitTx).mockRejectedValue(refused("submitted_differently"));
    expect(await track(id)).toMatchObject({ status: "needs_support", reason: "submitted_differently" });
  });

  describe("past the deadline, refused by submit-tx", () => {
    beforeEach(() => {
      vi.setSystemTime(DEADLINE);
      vi.mocked(submitTx).mockRejectedValue(refused());
    });

    it("always asks submit-tx first, then relays a spoke's deposit once for its refund", async () => {
      const { id } = await prepare();
      expect(await track(id)).toMatchObject({ status: "failed", funds: "returning" });
      expect(submitTx).toHaveBeenCalledTimes(1);
      expect(relaySpokeTx).toHaveBeenCalledExactlyOnceWith(
        SODAX_SWAPS_BASE_URL,
        FROM_SPOKE.intent.srcChain,
        TX,
        undefined,
      );
    });

    it("relays a deposit once: a later call answers from that, without relaying again", async () => {
      const { id } = await prepare();
      expect(await track(id)).toMatchObject({ status: "failed", funds: "returning" });
      // A second relay of it may be refused, which would read as a refusal of the intent.
      vi.mocked(relaySpokeTx).mockResolvedValue(false);
      expect(await track(id)).toMatchObject({ status: "failed", funds: "returning" });
      expect(relaySpokeTx).toHaveBeenCalledTimes(1);
    });

    it("hands a second deposit refused under the same quote to a person, never reported as the first's refund", async () => {
      const { id } = await prepare();
      const second = `0x${"b".repeat(64)}`;
      expect(await track(id)).toMatchObject({ status: "failed", funds: "returning" });
      expect(await track(id, second)).toMatchObject({ status: "needs_support", reason: "submit_refused" });
      expect(postToDiscord).toHaveBeenCalled();
      expect(relaySpokeTx).toHaveBeenCalledExactlyOnceWith(
        SODAX_SWAPS_BASE_URL,
        FROM_SPOKE.intent.srcChain,
        TX,
        undefined,
      );
      // The first deposit's own answer stands.
      expect(await track(id)).toMatchObject({ status: "failed", funds: "returning" });
    });

    it("says only one of two deposits tracked at once is refunding: the other is a person's", async () => {
      const { id } = await prepare();
      const states = await Promise.all([track(id), track(id, `0x${"b".repeat(64)}`)]);
      expect(states.map(({ status }) => status).sort()).toEqual(["failed", "needs_support"]);
    });

    it("sends the relay data with a deposit whose chain commits only its hash", async () => {
      const { id } = await prepare(FROM_SPOKE, { srcChainKey: "solana" });
      const signature = "5".repeat(88);
      expect(await track(id, signature)).toMatchObject({ status: "failed", funds: "returning" });
      // Under the relay id of the chain the wallet signed on, which a real swap's intent names too.
      expect(relaySpokeTx).toHaveBeenCalledWith(
        SODAX_SWAPS_BASE_URL,
        intentChainId("solana"),
        signature,
        FROM_SPOKE.relayData,
      );
    });

    it("hands it to a person when the relay doesn't take it, and tries again on the next call", async () => {
      const { id } = await prepare();
      vi.mocked(relaySpokeTx).mockResolvedValue(false);
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "submit_refused" });
      vi.mocked(relaySpokeTx).mockResolvedValue(true);
      expect(await track(id)).toMatchObject({ status: "failed", funds: "returning" });
    });

    it("lets a relay failure that may pass be retried, a key refusal included", async () => {
      const { id } = await prepare();
      vi.mocked(relaySpokeTx).mockRejectedValue(new ActionError("RATE_LIMITED", "later"));
      await expect(track(id)).rejects.toMatchObject({ code: "RATE_LIMITED" });
      // Past the swap's send, never "get a new key": only the key that prepared it can track it.
      vi.mocked(relaySpokeTx).mockRejectedValue(new ActionError("API_KEY_REQUIRED", "key"));
      await expect(track(id)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
    });

    it("hands a relay that refuses the deposit to a person, with the operator alerted", async () => {
      const { id } = await prepare();
      vi.mocked(relaySpokeTx).mockRejectedValue(new ActionError("SWAP_REJECTED", "No."));
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "submit_refused" });
      expect(postToDiscord).toHaveBeenCalled();
    });

    it("relays nothing from the hub, where the expired intent is refunded as it is", async () => {
      vi.setSystemTime(Number(FROM_HUB.intent.deadline) * 1000);
      const { id } = await prepare(FROM_HUB);
      expect(await track(id)).toMatchObject({ status: "failed", funds: "returning" });
      expect(relaySpokeTx).not.toHaveBeenCalled();
    });
  });

  describe("a filled swap to another chain", () => {
    const solved = { status: "solved", result: { dstIntentTxHash: HUB_TX, fillTxHash: FILL } };
    beforeEach(() => vi.mocked(getSubmitTxStatus).mockResolvedValue(solved));

    it("is confirmed by the relay packet to its destination", async () => {
      const { id } = await prepare();
      vi.mocked(getSolvedPacket).mockResolvedValue({ status: "executed", dstChainId: 30, dstTxHash: "0xdd" });
      expect(await track(id)).toMatchObject({ status: "delivered", arrival: "confirmed", dstTxHash: "0xdd" });
      expect(getSolvedPacket).toHaveBeenCalledWith(SODAX_SWAPS_BASE_URL, FILL, "0x2105.base");
      expect(BASE_RELAY_ID).toBe("30");
    });

    it("stays on its way, to ask again, while the packet isn't there", async () => {
      const { id } = await prepare();
      const result = await track(id);
      expect(result).toMatchObject({ status: "delivered", arrival: "final_hop", retryAfterSec: 15 });
      expect(result).not.toHaveProperty("dstTxHash");
    });

    it.each(["bitcoin", "injective-1"])(
      "calls a swap to %s on its way, without asking the relay",
      async dstChainKey => {
        const { id } = await prepare(FROM_SPOKE, { dstChainKey });
        vi.mocked(getSolvedPacket).mockResolvedValue({ status: "executed", dstChainId: 0, dstTxHash: "0xdd" });
        const result = await track(id);
        expect(result).toMatchObject({ status: "delivered", arrival: "final_hop" });
        expect(result).not.toHaveProperty("retryAfterSec");
        expect(getSolvedPacket).not.toHaveBeenCalled();
      },
    );

    it("stops asking once the service refuses the packet: the recipient's balance says", async () => {
      const { id } = await prepare();
      vi.mocked(getSolvedPacket).mockRejectedValue(refused());
      const result = await track(id);
      expect(result).toMatchObject({ status: "delivered", arrival: "final_hop" });
      expect(result).not.toHaveProperty("retryAfterSec");
    });

    it("doesn't take a packet to another chain for the arrival", async () => {
      const { id } = await prepare();
      vi.mocked(getSolvedPacket).mockResolvedValue({ status: "executed", dstChainId: 1, dstTxHash: "0xdd" });
      expect(await track(id)).toMatchObject({ status: "delivered", arrival: "final_hop" });
    });

    it("stops asking once the swap is no longer followed, and without a fill hash", async () => {
      const { id } = await prepare();
      vi.setSystemTime(DEADLINE + INTENT_GRACE_MS - 1);
      expect(await track(id)).toMatchObject({ arrival: "final_hop", retryAfterSec: 15 });
      const late = await prepare(FROM_SPOKE);
      vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "solved", result: { dstIntentTxHash: HUB_TX } });
      const result = await track(late.id);
      expect(result).toMatchObject({ status: "delivered", arrival: "final_hop" });
      expect(result).not.toHaveProperty("retryAfterSec");
    });
  });

  it("retries a status the swap service can't give only while the swap is followed, then hands it to a person", async () => {
    const { id } = await prepare();
    vi.mocked(getSubmitTxStatus).mockRejectedValue(new ActionError("UPSTREAM_UNAVAILABLE", "504"));
    await expect(track(id)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    vi.setSystemTime(DEADLINE + INTENT_GRACE_MS);
    expect(await track(id)).toMatchObject({ status: "needs_support", reason: "stalled" });
  });

  it("says nothing of a row that doesn't name its intent until the chain ties the transaction to the quote", async () => {
    const { id } = await prepare();
    vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "solved", result: { dstIntentTxHash: HUB_TX } });
    vi.mocked(checkSent).mockRejectedValue(new ActionError("CHAIN_UNAVAILABLE", "rpc"));
    await expect(track(id)).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE", retryable: true });
    // A transaction shown to be another's refuses it.
    vi.mocked(checkSent).mockResolvedValue("other");
    await expect(track(id)).rejects.toMatchObject({ code: "INVALID_TX_HASH", details: { reason: "other" } });
    vi.mocked(checkSent).mockResolvedValue("ok");
    expect(await track(id)).toMatchObject({ status: "delivered" });
  });

  it("hands a swap still waiting half an hour past its deadline to a person", async () => {
    const { id } = await prepare();
    vi.mocked(getSubmitTxStatus).mockResolvedValue({ status: "relaying" });
    vi.setSystemTime(DEADLINE + INTENT_GRACE_MS - 1);
    expect(await track(id)).toMatchObject({ status: "in_progress" });
    vi.setSystemTime(DEADLINE + INTENT_GRACE_MS);
    expect(await track(id)).toMatchObject({ status: "needs_support", reason: "stalled" });
    expect(postToDiscord).toHaveBeenCalled();
  });

  it("refuses a transaction the swap service followed for another intent, and one it followed for this one passes", async () => {
    const { id } = await prepare();
    const other = { status: "solved", result: { dstIntentTxHash: HUB_TX, intent_hash: `0x${"e".repeat(64)}` } };
    vi.mocked(getSubmitTxStatus).mockResolvedValue(other);
    await expect(track(id)).rejects.toMatchObject({
      code: "INVALID_TX_HASH",
      details: { field: "txHash", reason: "other" },
    });
    const own = { status: "relayed", result: { dstIntentTxHash: HUB_TX, intent_hash: intentHash(FROM_SPOKE.intent) } };
    vi.mocked(getSubmitTxStatus).mockResolvedValue(own);
    expect(await track(id)).toMatchObject({ status: "in_progress", stage: "relayed" });
  });

  it("hands a batch of transfers to a person, though its row names another's intent", async () => {
    const { id } = await prepare();
    const row = { status: "relayed", result: { dstIntentTxHash: HUB_TX, intent_hash: `0x${"e".repeat(64)}` } };
    vi.mocked(getSubmitTxStatus).mockResolvedValue(row);
    vi.mocked(checkSent).mockResolvedValue("multiple");
    expect(await track(id)).toMatchObject({ status: "needs_support", reason: "multiple_messages" });
    expect(postToDiscord).toHaveBeenCalled();
    expect(submitTx).not.toHaveBeenCalled();
  });

  it("takes a row naming this quote's intent without reading the chain", async () => {
    const { id } = await prepare();
    const row = { status: "relayed", result: { dstIntentTxHash: HUB_TX, intent_hash: intentHash(FROM_SPOKE.intent) } };
    vi.mocked(getSubmitTxStatus).mockResolvedValue(row);
    vi.mocked(checkSent).mockResolvedValue("multiple");
    expect(await track(id)).toMatchObject({ status: "in_progress", stage: "relayed" });
    expect(checkSent).not.toHaveBeenCalled();
    expect(submitTx).not.toHaveBeenCalled();
  });

  describe("a failed intent on the hub", () => {
    const FAILED = {
      status: "failed",
      result: { dstIntentTxHash: HUB_TX, intent_hash: intentHash(FROM_SPOKE.intent) },
    };
    beforeEach(() => {
      vi.mocked(getSubmitTxStatus).mockResolvedValue(FAILED);
    });

    it("follows a kept cancel until the deadline, then waits for the refund, and hands it to a person half an hour on", async () => {
      const kept = await prepare();
      await asKey("sodax_a", () => swapRecords.cancelSent(kept, `0x${"c".repeat(64)}`));
      vi.setSystemTime(DEADLINE - 1);
      expect(await track(kept.id)).toMatchObject({ status: "in_progress", stage: "cancelling" });
      vi.setSystemTime(DEADLINE);
      expect(await track(kept.id)).toMatchObject({ status: "in_progress", stage: "refunding" });
      vi.setSystemTime(DEADLINE + INTENT_GRACE_MS - 1);
      expect(await track(kept.id)).toMatchObject({ status: "in_progress", stage: "refunding" });
      expect(postToDiscord).not.toHaveBeenCalled();
      vi.setSystemTime(DEADLINE + INTENT_GRACE_MS);
      expect(await track(kept.id)).toMatchObject({ status: "needs_support", reason: "stalled" });
      expect(postToDiscord).toHaveBeenCalled();
      vi.mocked(getSubmitTxStatus).mockResolvedValue({ ...FAILED, intentCancelled: true });
      expect(await track(kept.id)).toMatchObject({ status: "failed", funds: "returned" });
    });

    it("offers a cancel before the deadline, then waits for the refund, and hands it to a person half an hour on", async () => {
      const { id } = await prepare();
      expect(await track(id)).toMatchObject({ status: "failed", funds: "cancel_to_recover" });
      vi.setSystemTime(DEADLINE);
      expect(await track(id)).toMatchObject({ status: "in_progress", stage: "refunding" });
      vi.setSystemTime(DEADLINE + INTENT_GRACE_MS);
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "stalled" });
      expect(postToDiscord).toHaveBeenCalled();
      vi.mocked(getSubmitTxStatus).mockResolvedValue({ ...FAILED, relayedForRefundAt: "t" });
      expect(await track(id)).toMatchObject({ status: "failed", funds: "returning" });
    });

    it("holds a deposit whose hub transaction didn't create the intent, past the deadline too", async () => {
      const { id } = await prepare();
      vi.mocked(createdIntentIn).mockResolvedValue(false);
      vi.setSystemTime(DEADLINE);
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "held_on_hub" });
      expect(postToDiscord).toHaveBeenCalled();
    });
  });

  it("offers a cancel only for an intent the deposit created on the hub, else hands it to a person", async () => {
    const { id } = await prepare();
    const failed = {
      status: "failed",
      result: { dstIntentTxHash: HUB_TX, intent_hash: intentHash(FROM_SPOKE.intent) },
    };
    vi.mocked(getSubmitTxStatus).mockResolvedValue(failed);
    expect(await track(id)).toMatchObject({ status: "failed", funds: "cancel_to_recover" });
    expect(createdIntentIn).toHaveBeenCalledWith(HUB_TX, intentHash(FROM_SPOKE.intent));
    // The swap step signed twice: the hub ran the second deposit, but the quote's intent is the first's, still open.
    vi.mocked(createdIntentIn).mockResolvedValue(false);
    expect(await track(id, `0x${"b".repeat(64)}`)).toMatchObject({ status: "needs_support", reason: "held_on_hub" });
    expect(postToDiscord).toHaveBeenCalled();
  });

  it("answers two calls at once for one transaction with one check", async () => {
    const { id } = await prepare();
    const [first, second] = await Promise.all([track(id), track(id)]);
    expect(first).toEqual(second);
    expect(submitTx).toHaveBeenCalledTimes(1);
  });
});
