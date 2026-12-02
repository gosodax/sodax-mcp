import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runWithRequestContext } from "../requestContext.js";
import { clearAlerts } from "../shared/alerts.js";
import { ActionError } from "../shared/errors.js";
import { clearSubmitMemo } from "../shared/follow.js";
import { LAST_ANSWER_MS, MemoryRecordBackend } from "../shared/recordStore.js";
import { checkSent } from "../shared/sentTx.js";
import { initSodax } from "../sodax.js";
import { getBridgeTxStatus, submitBridgeTx } from "./bridgeApi.js";
import { BRIDGE_KEEP_MS, BRIDGE_WAIT_MS, bridgeRecords } from "./records.js";
import { trackBridge } from "./track.js";

vi.mock("./bridgeApi.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./bridgeApi.js")>()),
  getBridgeTxStatus: vi.fn(),
  submitBridgeTx: vi.fn(),
}));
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

const asKey = <T>(apiKey: string, fn: () => T) => runWithRequestContext({ apiKey }, fn);
const prepare = (srcChainKey = "0xa4b1.arbitrum") =>
  asKey("sodax_a", () =>
    bridgeRecords.put(
      { srcChainKey, dstChainKey: "0x2105.base", srcAddress: SENDER, relayData: RELAY_DATA },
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
  clearAlerts();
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

  it("reports the bridge service's row, and never calls an executed bridge arrived", async () => {
    const { id } = await prepare();
    vi.mocked(getBridgeTxStatus).mockResolvedValue({ status: "executed", result: { dstIntentTxHash: HUB_TX } });
    expect(await track(id)).toMatchObject({ status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX });
    expect(submitBridgeTx).not.toHaveBeenCalled();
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
