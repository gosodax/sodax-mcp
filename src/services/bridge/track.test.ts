import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRelayTransactionPackets } from "../relay.js";
import { runWithRequestContext } from "../requestContext.js";
import { clearAlerts } from "../shared/alerts.js";
import { ActionError } from "../shared/errors.js";
import { clearSubmitMemo } from "../shared/follow.js";
import { hookFailedIn } from "../shared/hubTx.js";
import { LAST_HOP_UNREAD_MS, LAST_HOP_WAIT_MS, clearLastHopMemo } from "../shared/lastHop.js";
import { LAST_ANSWER_MS, MemoryRecordBackend } from "../shared/recordStore.js";
import { checkSent } from "../shared/sentTx.js";
import { initSodax } from "../sodax.js";
import { getBridgeTxStatus, submitBridgeTx } from "./bridgeApi.js";
import { BRIDGE_KEEP_MS, BRIDGE_WAIT_MS, bridgeRecords } from "./records.js";
import { trackBridge } from "./track.js";

// Discord takes every alert, so a result says the operator was alerted.
vi.mock("../discord.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../discord.js")>()),
  postToDiscord: vi.fn(async () => true),
}));

vi.mock("./bridgeApi.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./bridgeApi.js")>()),
  getBridgeTxStatus: vi.fn(),
  submitBridgeTx: vi.fn(),
}));
vi.mock("../relay.js", () => ({ getRelayTransactionPackets: vi.fn() }));
vi.mock("../shared/sentTx.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../shared/sentTx.js")>()),
  checkSent: vi.fn(),
}));

vi.mock("../shared/hubTx.js", () => ({
  hookFailedIn: vi.fn(),
  createdIntentIn: vi.fn(),
  clearHubReceipts: () => undefined,
}));

await initSodax();

const NOW = Date.parse("2026-12-01T12:00:00Z");
const MINUTE = 60_000;
const TX = `0x${"a".repeat(64)}`;
const HUB_TX = `0x${"1".repeat(64)}`;
const SENDER = `0x${"1".repeat(40)}`;
const RELAY_DATA = { address: `0x${"4".repeat(40)}`, payload: "0x1234" };
const DEPOSIT_CALLDATA = "0x5678";

const asKey = <T>(apiKey: string, fn: () => T) => runWithRequestContext({ apiKey }, fn);
const DST_TX = `0x${"2".repeat(64)}`;
// The hub's packet to a chain by its relay id (Base is 30, Arbitrum 23).
const packet = (dst_chain_id: number, status = "executed") =>
  ({ success: true, data: [{ dst_chain_id, status, dst_tx_hash: DST_TX }] }) as never;
const prepare = (srcChainKey = "0xa4b1.arbitrum", dstChainKey = "0x2105.base") =>
  asKey("sodax_a", () =>
    bridgeRecords.put(
      {
        srcChainKey,
        dstChainKey,
        srcAddress: SENDER,
        relayData: RELAY_DATA,
        ...(srcChainKey === "sonic" && { depositCalldata: DEPOSIT_CALLDATA }),
      },
      NOW + BRIDGE_KEEP_MS,
    ),
  );
const track = (bridgeId: string, txHash = TX, apiKey = "sodax_a") =>
  asKey(apiKey, () => trackBridge({ txHash, bridgeId }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  bridgeRecords.use(new MemoryRecordBackend());
  clearSubmitMemo();
  clearLastHopMemo();
  clearAlerts();
  vi.mocked(getRelayTransactionPackets).mockReset().mockResolvedValue({ success: false, message: "not found" });
  vi.mocked(getBridgeTxStatus).mockResolvedValue(null);
  vi.mocked(submitBridgeTx).mockResolvedValue("inserted");
  vi.mocked(checkSent).mockResolvedValue("ok");
  vi.mocked(hookFailedIn).mockReset().mockResolvedValue(false);
});
afterEach(() => vi.useRealTimers());

describe("trackBridge", () => {
  it("submits the transaction with the relay data kept at prepare", async () => {
    const { id } = await prepare();
    const result = await track(id);
    expect(result).toMatchObject({ status: "pending", reason: "submitted", txHash: TX, bridgeId: id });
    expect(result.chain?.key).toBe("0xa4b1.arbitrum");
    expect(result.toChain?.key).toBe("0x2105.base");
    expect(checkSent).toHaveBeenCalledWith(expect.anything(), TX, "bridge", RELAY_DATA.payload);
    expect(submitBridgeTx).toHaveBeenCalledExactlyOnceWith({
      txHash: TX,
      srcChainKey: "0xa4b1.arbitrum",
      walletAddress: SENDER,
      relayData: RELAY_DATA,
    });
  });

  it("tells a bridge from Sonic by its build's calldata, before a submit and on the row alike", async () => {
    const { id } = await prepare("sonic");
    await track(id);
    expect(checkSent).toHaveBeenCalledWith(expect.anything(), TX, "bridge", { calldata: DEPOSIT_CALLDATA });
    // Another Sonic bridge's transaction: refused, whether the bridge service has its row yet or not.
    const another = `0x${"b".repeat(64)}`;
    vi.mocked(checkSent).mockResolvedValue("other");
    await expect(track(id, another)).rejects.toMatchObject({ code: "INVALID_TX_HASH", details: { reason: "other" } });
    vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "executed", result: { dstIntentTxHash: HUB_TX } });
    await expect(track(id, another)).rejects.toMatchObject({ details: { reason: "other" } });
    expect(submitBridgeTx).toHaveBeenCalledTimes(1);
  });

  it("reports the bridge service's row, and doesn't call an executed bridge arrived by it", async () => {
    const { id } = await prepare();
    vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "executed", result: { dstIntentTxHash: HUB_TX } });
    expect(await track(id)).toMatchObject({ status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX });
    expect(submitBridgeTx).not.toHaveBeenCalled();
  });

  describe("the last hop from the hub", () => {
    beforeEach(() => {
      vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "executed", result: { dstIntentTxHash: HUB_TX } });
    });

    it("is confirmed by the hub transaction's executed packet to the destination chain", async () => {
      const { id } = await prepare();
      vi.mocked(getRelayTransactionPackets).mockResolvedValue(packet(30));
      const result = await track(id);
      expect(result).toMatchObject({ status: "delivered", arrival: "confirmed", hubTxHash: HUB_TX, dstTxHash: DST_TX });
      expect(result).not.toHaveProperty("retryAfterSec");
      expect(getRelayTransactionPackets).toHaveBeenCalledExactlyOnceWith({ chain_id: "146", tx_hash: HUB_TX });
    });

    it.each([
      ["no packet", { success: false, message: "not found" } as never],
      ["a packet not executed yet", packet(30, "executing")],
      ["a packet to another chain", packet(23)],
      [
        "a hash that isn't one",
        { success: true, data: [{ dst_chain_id: 30, status: "executed", dst_tx_hash: "a b" }] } as never,
      ],
      [
        "an executed packet without a hash",
        { success: true, data: [{ dst_chain_id: 30, status: "executed" }] } as never,
      ],
      ["packets that aren't a list", { success: true, data: null } as never],
    ])("is asked again for three minutes on %s, then left to the user", async (_name, answer) => {
      const { id } = await prepare();
      vi.mocked(getRelayTransactionPackets).mockResolvedValue(answer);
      expect(await track(id)).toMatchObject({ arrival: "final_hop", retryAfterSec: 15 });
      vi.setSystemTime(NOW + LAST_HOP_WAIT_MS - 1);
      expect(await track(id)).toMatchObject({ arrival: "final_hop", retryAfterSec: 15 });
      vi.setSystemTime(NOW + LAST_HOP_WAIT_MS);
      const last = await track(id);
      expect(last).toMatchObject({ status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX });
      expect(last).not.toHaveProperty("retryAfterSec");
      expect(last).not.toHaveProperty("dstTxHash");
    });

    it("stays on its way when the relay can't be read, and is confirmed by a later call", async () => {
      const { id } = await prepare();
      vi.mocked(getRelayTransactionPackets).mockRejectedValue(new Error("down"));
      expect(await track(id)).toMatchObject({ arrival: "final_hop", retryAfterSec: 15 });
      vi.mocked(getRelayTransactionPackets).mockResolvedValue(packet(30));
      expect(await track(id)).toMatchObject({ arrival: "confirmed", dstTxHash: DST_TX });
    });

    it("never says a payout unseen when the relay can't be read: unread past its wait, a person's past the bridge's", async () => {
      const { id } = await prepare();
      vi.mocked(getRelayTransactionPackets).mockRejectedValue(new Error("down"));
      expect(await track(id)).toMatchObject({ arrival: "final_hop", retryAfterSec: 15 });
      vi.setSystemTime(NOW + LAST_HOP_WAIT_MS);
      expect(await track(id)).toMatchObject({ arrival: "final_hop", retryAfterSec: 15 });
      vi.setSystemTime(NOW + LAST_HOP_UNREAD_MS);
      await expect(track(id)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
      vi.setSystemTime(NOW + BRIDGE_WAIT_MS);
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "stalled" });
    });

    it("gives a second deposit under one build its own wait for the last hop", async () => {
      const { id } = await prepare();
      expect(await track(id)).toMatchObject({ arrival: "final_hop", retryAfterSec: 15 });
      vi.setSystemTime(NOW + LAST_HOP_WAIT_MS);
      const hubTx = `0x${"3".repeat(64)}`;
      vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "executed", result: { dstIntentTxHash: hubTx } });
      expect(await track(id, `0x${"b".repeat(64)}`)).toMatchObject({ hubTxHash: hubTx, retryAfterSec: 15 });
    });

    it.each(["sonic", "injective-1"])("asks the relay nothing for a bridge to %s", async dstChainKey => {
      const { id } = await prepare("0xa4b1.arbitrum", dstChainKey);
      const result = await track(id);
      expect(result).toMatchObject({ status: "delivered", arrival: "final_hop" });
      expect(result).not.toHaveProperty("retryAfterSec");
      expect(getRelayTransactionPackets).not.toHaveBeenCalled();
    });

    it("asks the relay nothing for a bridge from Sonic: its row ends on the destination chain", async () => {
      const { id } = await prepare("sonic");
      expect(await track(id)).toMatchObject({ status: "delivered", arrival: "confirmed", dstTxHash: HUB_TX });
      expect(getRelayTransactionPackets).not.toHaveBeenCalled();
    });
  });

  it("answers not_found without its build, and refuses another key's", async () => {
    expect(await track("00000000-0000-4000-8000-000000000000")).toMatchObject({ status: "not_found" });
    const { id } = await prepare();
    await expect(track(id, TX, "sodax_b")).rejects.toMatchObject({ code: "QUOTE_KEY_MISMATCH" });
    expect(getBridgeTxStatus).not.toHaveBeenCalled();
  });

  it("hands a refused submit to a person: a bridge has no deadline to refund it by", async () => {
    const { id } = await prepare();
    vi.mocked(submitBridgeTx).mockRejectedValue(
      new ActionError("BRIDGE_REJECTED", "conflict", { details: { reason: "submitted_differently" } }),
    );
    expect(await track(id)).toMatchObject({ status: "needs_support", reason: "submitted_differently", alerted: true });
  });

  it("hands a bridge still relaying 45 minutes after its first track call to a person", async () => {
    const { id } = await prepare();
    vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "relaying" });
    expect(await track(id)).toMatchObject({ status: "in_progress", stage: "relaying" });
    vi.setSystemTime(NOW + BRIDGE_WAIT_MS - 1);
    expect(await track(id)).toMatchObject({ status: "in_progress" });
    vi.setSystemTime(NOW + BRIDGE_WAIT_MS);
    expect(await track(id)).toMatchObject({ status: "needs_support", reason: "stalled", alerted: false });
  });

  // Sent at the very end of its sign window and grace, a bridge is still followed for the whole wait.
  it("keeps the build for as long as a bridge sent at the last moment is followed", async () => {
    const { id } = await prepare();
    vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "relaying" });
    const lastSend = NOW + BRIDGE_KEEP_MS - LAST_ANSWER_MS - BRIDGE_WAIT_MS - 1;
    vi.setSystemTime(lastSend);
    expect(await track(id)).toMatchObject({ status: "in_progress" });
    vi.setSystemTime(lastSend + BRIDGE_WAIT_MS - 1);
    expect(await track(id)).toMatchObject({ status: "in_progress" });
  });

  it("hands a bridge first tracked late to a person before its build goes, never not_found", async () => {
    const { id } = await prepare();
    vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "relaying" });
    vi.setSystemTime(NOW + BRIDGE_KEEP_MS - 10 * 60_000);
    expect(await track(id)).toMatchObject({ status: "in_progress" });
    vi.setSystemTime(NOW + BRIDGE_KEEP_MS - LAST_ANSWER_MS);
    expect(await track(id)).toMatchObject({ status: "needs_support", reason: "stalled" });
  });

  describe("a deposit the hub took but couldn't go on with", () => {
    beforeEach(() => {
      vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "executed", result: { dstIntentTxHash: HUB_TX } });
      vi.mocked(hookFailedIn).mockResolvedValue(true);
    });

    it.each(["0x2105.base", "sonic"])("is held on the hub for a person, never on its way to %s", async dstChainKey => {
      const { id } = await prepare("0xa4b1.arbitrum", dstChainKey);
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "held_on_hub", alerted: true });
      expect(hookFailedIn).toHaveBeenCalledWith(HUB_TX);
      expect(getRelayTransactionPackets).not.toHaveBeenCalled();
    });

    it("isn't asked of a bridge from Sonic, which the hub runs in the user's own transaction", async () => {
      const { id } = await prepare("sonic");
      expect(await track(id)).toMatchObject({ status: "delivered", arrival: "confirmed" });
      expect(hookFailedIn).not.toHaveBeenCalled();
    });

    it("waits for a hub node that doesn't show the hub transaction yet, never calls it on its way", async () => {
      vi.mocked(hookFailedIn).mockRejectedValue(new ActionError("CHAIN_UNAVAILABLE", "not yet"));
      const { id } = await prepare();
      await expect(track(id)).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE", retryable: true });
    });
  });

  describe("a row the bridge service failed or gave up on", () => {
    // The deposit's packet from Arbitrum (relay id 23), executed on the hub (146).
    const toHub = { success: true, data: [{ dst_chain_id: 146, status: "executed", dst_tx_hash: HUB_TX }] } as never;

    it.each([
      ["failed", { status: "failed" }],
      ["given up on", { status: "relaying", abandonedAt: "2026-12-01T12:30:00Z" }],
    ] as const)(
      "goes on as executed once the relay shows the deposit ran on the hub after all (%s)",
      async (_, row) => {
        const { id } = await prepare();
        vi.mocked(getBridgeTxStatus).mockResolvedValue(row);
        vi.mocked(getRelayTransactionPackets).mockImplementation(async ({ tx_hash }) =>
          tx_hash === TX ? toHub : packet(30),
        );
        expect(await track(id)).toMatchObject({ status: "delivered", arrival: "confirmed", dstTxHash: DST_TX });
        expect(getRelayTransactionPackets).toHaveBeenCalledWith({ chain_id: "23", tx_hash: TX });
        expect(hookFailedIn).toHaveBeenCalledWith(HUB_TX);
      },
    );

    it("hands a failed one the relay didn't carry to a person, with the operator alerted", async () => {
      const { id } = await prepare();
      vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "failed" });
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "failed", alerted: true });
    });

    describe("whose deposit's packet is still on the relay", () => {
      const toHubAs = (status: string) =>
        ({ success: true, data: [{ dst_chain_id: 146, status, dst_tx_hash: "" }] }) as never;
      const relayHas = (status: string) =>
        vi
          .mocked(getRelayTransactionPackets)
          .mockImplementation(async ({ tx_hash }) =>
            tx_hash === TX ? (status === "executed" ? toHub : toHubAs(status)) : packet(30),
          );

      it.each(["pending", "validating", "executing"])(
        "waits for a failed one while its packet is %s, and reports it once it lands",
        async status => {
          const { id } = await prepare();
          vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "failed" });
          relayHas(status);
          expect(await track(id)).toMatchObject({ status: "in_progress", stage: "relaying" });
          vi.setSystemTime(NOW + 5 * MINUTE);
          relayHas("executed");
          expect(await track(id)).toMatchObject({ status: "delivered", arrival: "confirmed", dstTxHash: DST_TX });
        },
      );

      // The relay has no failed state: a packet it can't run stays on its way for good.
      it("hands a failed one to a person once the bridge's wait is over, with the operator alerted", async () => {
        const { id } = await prepare();
        vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "failed" });
        relayHas("executing");
        expect(await track(id)).toMatchObject({ status: "in_progress" });
        vi.setSystemTime(NOW + BRIDGE_WAIT_MS - 1);
        expect(await track(id)).toMatchObject({ status: "in_progress" });
        vi.setSystemTime(NOW + BRIDGE_WAIT_MS);
        expect(await track(id)).toMatchObject({ status: "needs_support", reason: "failed", alerted: true });
      });

      it("alerts on a failed one first tracked in its build's last minutes, where the wait it starts is over", async () => {
        const { id } = await prepare();
        vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "failed" });
        relayHas("executing");
        vi.setSystemTime(NOW + BRIDGE_KEEP_MS - LAST_ANSWER_MS);
        expect(await track(id)).toMatchObject({ status: "needs_support", reason: "failed", alerted: true });
      });

      it("takes a state the relay doesn't list as no packet on its way", async () => {
        const { id } = await prepare();
        vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "failed" });
        relayHas("dropped");
        expect(await track(id)).toMatchObject({ status: "needs_support", reason: "failed", alerted: true });
      });

      it("leaves one given up on to the service, which paged its operators", async () => {
        const { id } = await prepare();
        vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "relaying", abandonedAt: "2026-12-01T12:30:00Z" });
        relayHas("pending");
        expect(await track(id)).toMatchObject({ status: "needs_support", reason: "abandoned" });
      });
    });

    it("says one given up on and not carried was flagged by the service itself", async () => {
      const { id } = await prepare();
      vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "relaying", abandonedAt: "2026-12-01T12:30:00Z" });
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "abandoned", alerted: false });
    });

    it("is asked again while the relay can't be read: that says nothing either way", async () => {
      const { id } = await prepare();
      vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "failed" });
      vi.mocked(getRelayTransactionPackets).mockRejectedValue(new Error("down"));
      await expect(track(id)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
    });

    it("hands a failed one to a person once the bridge's wait is over, the relay still unreadable", async () => {
      const { id } = await prepare();
      vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "failed" });
      vi.mocked(getRelayTransactionPackets).mockRejectedValue(new Error("down"));
      await expect(track(id)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
      vi.setSystemTime(NOW + BRIDGE_WAIT_MS);
      expect(await track(id)).toMatchObject({ status: "needs_support", reason: "failed", alerted: true });
    });

    it("asks the relay for a bridge from Sonic's packet to its destination", async () => {
      const { id } = await prepare("sonic");
      vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "failed" });
      vi.mocked(getRelayTransactionPackets).mockResolvedValue(packet(30));
      expect(await track(id)).toMatchObject({ status: "delivered", arrival: "confirmed", dstTxHash: DST_TX });
      expect(getRelayTransactionPackets).toHaveBeenCalledWith({ chain_id: "146", tx_hash: TX });
    });
  });

  it.each([
    ["an approve's hash", "no_log", null],
    ["another bridge's transaction, with a row of its own", "other", { status: "relaying" }],
  ] as const)("starts its wait at the bridge's own transaction, not at %s tracked first", async (_, shows, row) => {
    const { id } = await prepare();
    vi.mocked(getBridgeTxStatus).mockResolvedValue(row);
    vi.mocked(checkSent).mockResolvedValueOnce(shows);
    await expect(track(id, `0x${"e".repeat(64)}`)).rejects.toMatchObject({ code: "INVALID_TX_HASH" });
    vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "relaying" });
    const sent = NOW + 20 * 60_000;
    vi.setSystemTime(sent);
    expect(await track(id)).toMatchObject({ status: "in_progress" });
    vi.setSystemTime(sent + BRIDGE_WAIT_MS - 1);
    expect(await track(id)).toMatchObject({ status: "in_progress" });
    vi.setSystemTime(sent + BRIDGE_WAIT_MS);
    expect(await track(id)).toMatchObject({ status: "needs_support", reason: "stalled" });
  });

  it("bounds a deposit never mined by its build's end, since its own wait hasn't started", async () => {
    const { id } = await prepare();
    vi.mocked(checkSent).mockResolvedValue("not_mined");
    expect(await track(id)).toMatchObject({ status: "pending", reason: "not_mined" });
    vi.setSystemTime(NOW + BRIDGE_KEEP_MS - LAST_ANSWER_MS - 1);
    expect(await track(id)).toMatchObject({ status: "pending", reason: "not_mined" });
    vi.setSystemTime(NOW + BRIDGE_KEEP_MS - LAST_ANSWER_MS);
    expect(await track(id)).toMatchObject({ status: "needs_support", reason: "stalled" });
  });
});
