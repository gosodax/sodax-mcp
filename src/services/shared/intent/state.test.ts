import { describe, expect, it } from "vitest";
import type { FollowState } from "../states.js";
import type { IntentRecord } from "./records.js";
import { intentState, whyNotCancellable } from "./state.js";
import type { SubmitTxStatus } from "./types.js";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const HUB_TX = `0x${"1".repeat(64)}`;
const FILL = `0x${"2".repeat(64)}`;

const record = (over: Partial<IntentRecord> = {}): IntentRecord =>
  ({
    id: "q",
    keyHash: "k",
    expiresAt: NOW + 60 * 60_000,
    srcChainKey: "0xa4b1.arbitrum",
    dstChainKey: "0x2105.base",
    srcAddress: "0x0",
    intent: { deadline: String(NOW / 1000 + 600) },
    relayData: { address: "0x0", payload: "0x" },
    minimumReceived: { amount: "1", symbol: "USDC", chainName: "Base" },
    ...over,
  }) as IntentRecord;
const row = (over: Partial<SubmitTxStatus>): SubmitTxStatus => ({ status: "pending", ...over });
const state = (r: Partial<SubmitTxStatus>, rec = record()) => intentState(rec, row(r));

describe("intentState", () => {
  it.each<[string, Partial<SubmitTxStatus>, FollowState]>([
    ["queued", { status: "pending" }, { status: "pending", reason: "queued", retryAfterSec: 15 }],
    ["relaying", { status: "relaying" }, { status: "in_progress", stage: "relaying", retryAfterSec: 15 }],
    [
      "posted to the solver, on the hub",
      { status: "posted_execution", result: { dstIntentTxHash: HUB_TX } },
      { status: "in_progress", stage: "posted_execution", hubTxHash: HUB_TX, retryAfterSec: 15 },
    ],
    ["a status added upstream", { status: "settling" }, { status: "in_progress", stage: "unknown", retryAfterSec: 15 }],
    [
      "filled, to another chain",
      { status: "solved", result: { dstIntentTxHash: HUB_TX, fillTxHash: FILL } },
      { status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX, fillTxHash: FILL },
    ],
    ["filled, no fill hash", { status: "solved" }, { status: "delivered", arrival: "final_hop" }],
    ["cancelled", { status: "failed", intentCancelled: true }, { status: "failed", funds: "returned" }],
    [
      "cancelled wins over refunding",
      { status: "failed", intentCancelled: true, relayedForRefundAt: "t" },
      { status: "failed", funds: "returned" },
    ],
    ["relayed for refund", { status: "failed", relayedForRefundAt: "t" }, { status: "failed", funds: "returning" }],
    [
      "failed with its intent on the hub",
      { status: "failed", result: { dstIntentTxHash: HUB_TX } },
      { status: "failed", funds: "cancel_to_recover" },
    ],
    [
      "given up on the hub",
      { status: "failed", abandonedAt: "t", result: { dstIntentTxHash: HUB_TX } },
      { status: "failed", funds: "cancel_to_recover" },
    ],
    ["failed before the hub", { status: "failed" }, { status: "needs_support", reason: "failed", alerted: false }],
    [
      "given up before the hub",
      { status: "failed", abandonedAt: "t" },
      { status: "needs_support", reason: "abandoned", alerted: false },
    ],
  ])("%s", (_name, r, expected) => {
    expect(state(r)).toEqual(expected);
  });

  it("calls a fill to the hub the arrival", () => {
    expect(state({ status: "solved", result: { fillTxHash: FILL } }, record({ dstChainKey: "sonic" }))).toEqual({
      status: "delivered",
      arrival: "confirmed",
      fillTxHash: FILL,
      dstTxHash: FILL,
    });
  });

  it("drops a fill hash that isn't a hub transaction's", () => {
    expect(state({ status: "solved", result: { fillTxHash: "5Kd3solanaSignature" } })).toEqual({
      status: "delivered",
      arrival: "final_hop",
    });
  });

  describe("with a cancel sent", () => {
    const sent = (ago: number) => record({ cancelTxHash: "0xc", cancelSentAt: NOW - ago });
    const cancelling: FollowState = { status: "in_progress", stage: "cancelling", retryAfterSec: 15 };

    it.each<[string, Partial<SubmitTxStatus>]>([
      ["still queued", { status: "pending" }],
      ["still with the solver", { status: "posted_execution", result: { dstIntentTxHash: HUB_TX } }],
      ["failed, not shown cancelled", { status: "failed", result: { dstIntentTxHash: HUB_TX } }],
      ["given up, the flag gone", { status: "failed", abandonedAt: "t", result: { dstIntentTxHash: HUB_TX } }],
    ])("follows a kept cancel as a step, however long ago it was sent: %s", (_name, r) => {
      expect(state(r, sent(60_000))).toEqual(cancelling);
      expect(state(r, sent(24 * 60 * 60_000))).toEqual(cancelling);
    });

    it("never offers a second cancel", () => {
      const failed = { status: "failed", result: { dstIntentTxHash: HUB_TX } };
      expect(state(failed, sent(60 * 60_000))).not.toMatchObject({ funds: "cancel_to_recover" });
    });

    it.each<[string, Partial<SubmitTxStatus>, FollowState["status"]]>([
      ["shown cancelled", { status: "failed", intentCancelled: true }, "failed"],
      ["shown cancelled before the row failed", { status: "posted_execution", intentCancelled: true }, "failed"],
      ["filled first", { status: "solved" }, "delivered"],
      ["refunding", { status: "failed", relayedForRefundAt: "t" }, "failed"],
    ])("lets the row's own end stand: %s", (_name, r, status) => {
      expect(state(r, sent(60 * 60_000)).status).toBe(status);
    });
  });
});

describe("whyNotCancellable", () => {
  it.each<[string, SubmitTxStatus | null, string | undefined]>([
    ["no row", null, "not_submitted"],
    ["solved", row({ status: "solved", result: { dstIntentTxHash: HUB_TX } }), "solved"],
    ["cancelled", row({ status: "failed", intentCancelled: true, result: { dstIntentTxHash: HUB_TX } }), "cancelled"],
    ["refunding", row({ status: "failed", relayedForRefundAt: "t" }), "refunding"],
    ["not on the hub", row({ status: "relaying" }), "not_on_hub_yet"],
    ["on the hub", row({ status: "posted_execution", result: { dstIntentTxHash: HUB_TX } }), undefined],
  ])("%s", (_name, r, expected) => {
    expect(whyNotCancellable(r)).toBe(expected);
  });
});
