import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRelayTransactionPackets } from "../relay.js";
import { runWithRequestContext } from "../requestContext.js";
import { clearAlerts } from "../shared/alerts.js";
import { ActionError } from "../shared/errors.js";
import { clearSubmitMemo } from "../shared/follow.js";
import { LAST_HOP_WAIT_MS, clearLastHopMemo } from "../shared/lastHop.js";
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
});
