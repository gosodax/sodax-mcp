import { describe, expect, it } from "vitest";
import type { FollowState } from "../shared/states.js";
import type { BridgeTxStatus } from "./bridgeApi.js";
import type { BridgeRecord } from "./records.js";
import { bridgeState } from "./status.js";

const HUB_TX = `0x${"1".repeat(64)}`;
const record = (srcChainKey: string, dstChainKey: string): BridgeRecord => ({
  id: "b",
  keyHash: "k",
  expiresAt: 0,
  srcChainKey,
  dstChainKey,
  srcAddress: "0x0",
  relayData: { address: "0x0", payload: "0x" },
});
const FROM_SPOKE = record("0xa4b1.arbitrum", "0x2105.base");
const waiting = (stage: string): FollowState => ({ status: "in_progress", stage, retryAfterSec: 15 });
const executed = (dstIntentTxHash?: string): BridgeTxStatus => ({
  status: "executed",
  ...(dstIntentTxHash && { result: { dstIntentTxHash } }),
});

describe("bridgeState", () => {
  it.each<[string, BridgeTxStatus, FollowState]>([
    ["queued", { status: "pending" }, { status: "pending", reason: "queued", retryAfterSec: 15 }],
    ["relaying", { status: "relaying" }, waiting("relaying")],
    ["second leg running", { status: "relayed", result: { dstIntentTxHash: HUB_TX } }, waiting("relayed")],
    ["a status added upstream", { status: "settling" }, waiting("unknown")],
    ["failed", { status: "failed" }, { status: "needs_support", reason: "failed", alerted: false }],
    [
      "given up while relaying",
      { status: "relaying", abandonedAt: "t" },
      { status: "needs_support", reason: "abandoned", alerted: false },
    ],
    [
      "given up wins over failed",
      { status: "failed", abandonedAt: "t" },
      { status: "needs_support", reason: "abandoned", alerted: false },
    ],
  ])("%s", (_name, row, expected) => {
    expect(bridgeState(FROM_SPOKE, row)).toEqual(expected);
  });

  // From a spoke the row ends at the hub, and a deposit whose hub calls failed reads the same: never called arrived.
  it.each(["0x2105.base", "sonic", "solana"])("never calls a bridge from a spoke to %s arrived", dstChainKey => {
    expect(bridgeState(record("0xa4b1.arbitrum", dstChainKey), executed(HUB_TX))).toEqual({
      status: "delivered",
      arrival: "final_hop",
      hubTxHash: HUB_TX,
    });
  });

  it("calls a bridge from Sonic arrived by the destination chain's own transaction, however it spells it", () => {
    const solanaTx = "5".repeat(88);
    expect(bridgeState(record("sonic", "solana"), executed(solanaTx))).toEqual({
      status: "delivered",
      arrival: "confirmed",
      dstTxHash: solanaTx,
    });
    expect(bridgeState(record("sonic", "0xa4b1.arbitrum"), executed(HUB_TX))).toEqual({
      status: "delivered",
      arrival: "confirmed",
      dstTxHash: HUB_TX,
    });
  });

  // There the relay calls a packet executed once it sent the transaction, before the chain ran it.
  it.each(["bitcoin", "injective-1"])("calls a bridge from Sonic to %s sent, not arrived", dstChainKey => {
    expect(bridgeState(record("sonic", dstChainKey), executed("abc123"))).toEqual({
      status: "delivered",
      arrival: "final_hop",
      dstTxHash: "abc123",
    });
  });

  it("ends an executed row whatever hash it carries, or none", () => {
    expect(bridgeState(FROM_SPOKE, executed())).toEqual({ status: "delivered", arrival: "final_hop" });
    expect(bridgeState(record("sonic", "solana"), executed())).toEqual({ status: "delivered", arrival: "final_hop" });
  });
});
