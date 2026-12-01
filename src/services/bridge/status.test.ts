import { describe, expect, it } from "vitest";
import type { FollowState } from "../shared/states.js";
import type { BridgeTxStatus } from "./bridgeApi.js";
import type { BridgeRecord } from "./records.js";
import { bridgeState } from "./status.js";

const HUB_TX = `0x${"1".repeat(64)}`;
const record = (dstChainKey: string): BridgeRecord => ({
  id: "b",
  keyHash: "k",
  expiresAt: 0,
  srcChainKey: "0xa4b1.arbitrum",
  dstChainKey,
  srcAddress: "0x0",
  relayData: { address: "0x0", payload: "0x" },
});
const waiting = (stage: string): FollowState => ({ status: "in_progress", stage, retryAfterSec: 15 });

describe("bridgeState", () => {
  it.each<[string, BridgeTxStatus, FollowState]>([
    ["queued", { status: "pending" }, { status: "pending", reason: "queued", retryAfterSec: 15 }],
    ["relaying", { status: "relaying" }, waiting("relaying")],
    [
      "second leg running",
      { status: "relayed", result: { dstIntentTxHash: HUB_TX } },
      { ...waiting("relayed"), hubTxHash: HUB_TX } as FollowState,
    ],
    ["a status added upstream", { status: "settling" }, waiting("unknown")],
    ["executed without its hub tx", { status: "executed" }, waiting("relaying")],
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
    expect(bridgeState(record("0x2105.base"), row)).toEqual(expected);
  });

  // The row ends at the hub, and a deposit whose hub calls failed reads the same: never called arrived.
  it.each(["0x2105.base", "sonic", "solana"])("never calls an executed bridge to %s arrived", dstChainKey => {
    expect(bridgeState(record(dstChainKey), { status: "executed", result: { dstIntentTxHash: HUB_TX } })).toEqual({
      status: "delivered",
      arrival: "final_hop",
      hubTxHash: HUB_TX,
    });
  });
});
