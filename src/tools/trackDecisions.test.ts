import { describe, expect, it } from "vitest";
import type { FollowState, NeedsSupport } from "../services/shared/states.js";
import type { CancelResult } from "../services/swap/cancel.js";
import { trackDecision as bridgeTrackDecision } from "./bridgeDecisions.js";
import type { Decision } from "./nextAction.js";
import { nextActionSchema } from "./nextActionSchema.js";
import { cancelDecision, trackDecision } from "./swapDecisions.js";

const TX = `0x${"a".repeat(64)}`;
const HUB_TX = `0x${"1".repeat(64)}`;
const ID = "11111111-1111-4111-8111-111111111111";
const ARBITRUM = { key: "0xa4b1.arbitrum", name: "Arbitrum" };
const BASE = { key: "0x2105.base", name: "Base" };
const MINIMUM = { amount: "9.9", symbol: "USDC", chainName: "Base" };

const SUPPORT: NeedsSupport[] = [
  "failed",
  "abandoned",
  "submit_refused",
  "submitted_differently",
  "refund_relay_failed",
  "stalled",
  "cancel_unconfirmed",
];
const STATES: FollowState[] = [
  { status: "not_found" },
  { status: "pending", reason: "not_mined", retryAfterSec: 15 },
  { status: "pending", reason: "submitted", retryAfterSec: 15 },
  { status: "pending", reason: "queued", retryAfterSec: 15 },
  { status: "in_progress", stage: "relaying", retryAfterSec: 15 },
  { status: "in_progress", stage: "cancelling", retryAfterSec: 15 },
  { status: "delivered", arrival: "confirmed", dstTxHash: "0xdd" },
  { status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX, retryAfterSec: 15 },
  { status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX },
  { status: "failed", funds: "returned" },
  { status: "failed", funds: "returning" },
  { status: "failed", funds: "cancel_to_recover" },
  ...SUPPORT.flatMap(reason => [true, false].map(alerted => ({ status: "needs_support" as const, reason, alerted }))),
];

const swap = (state: FollowState) =>
  trackDecision({ txHash: TX, quoteId: ID, chain: ARBITRUM, toChain: BASE, minimumReceived: MINIMUM, ...state });
const bridge = (state: FollowState) =>
  bridgeTrackDecision({ txHash: TX, bridgeId: ID, chain: ARBITRUM, toChain: BASE, ...state });
const label = (state: FollowState) => JSON.stringify(state);

/** A sentence may forbid sending again; it may never ask for it. */
const asksToResend = (text: string) =>
  /\b(send|resend|sign)\b[^.]*\bagain\b/i.test(
    text.replace(/\b(must not|mustn't|not to|never|don't|do not)\b[^.]*/gi, ""),
  );

function everyDecision(decide: (state: FollowState) => Decision) {
  it.each(STATES.map(state => [label(state), state] as const))("%s", (_name, state) => {
    const decision = decide(state);
    expect(nextActionSchema.safeParse(decision.nextAction).success).toBe(true);
    expect(decision.nextStep.length).toBeGreaterThan(20);
    expect(asksToResend(decision.nextStep)).toBe(false);
    // A result that is over says where the funds ended; one that isn't has someone to act.
    if (decision.terminal) expect(decision.outcome).toBeDefined();
    else expect(decision.nextAction.type).not.toBe("none");
  });
}

describe("what follows a tracked swap", () => {
  everyDecision(swap);

  it("calls the same tool again with the full arguments while the swap waits", () => {
    for (const state of STATES.filter(s => s.status === "pending" || s.status === "in_progress")) {
      expect(swap(state)).toMatchObject({
        terminal: false,
        nextAction: {
          type: "call_tool",
          tool: "sodax_swap_submit_and_track",
          args: { txHash: TX, quoteId: ID },
          afterSec: 15,
        },
      });
    }
  });

  it("says arrived only when the arrival is confirmed", () => {
    const confirmed = swap({ status: "delivered", arrival: "confirmed", dstTxHash: "0xdd" });
    expect(confirmed).toMatchObject({ terminal: true, outcome: "succeeded" });
    expect(confirmed.nextStep).toContain("received at least 9.9 USDC on Base (transaction 0xdd)");
    const onItsWay = swap({ status: "delivered", arrival: "final_hop" });
    expect(onItsWay).toMatchObject({ terminal: true, outcome: "sent" });
    expect(onItsWay.nextStep).not.toMatch(/\b(received|arrived|complete)\b/);
    expect(onItsWay.nextStep).toContain("15 minutes");
    expect(swap({ status: "delivered", arrival: "final_hop", retryAfterSec: 15 })).toMatchObject({
      terminal: false,
      nextAction: { type: "call_tool", tool: "sodax_swap_submit_and_track" },
    });
  });

  it("offers a cancel only for funds that wait in an open intent", () => {
    expect(swap({ status: "failed", funds: "cancel_to_recover" })).toMatchObject({
      terminal: false,
      nextAction: {
        type: "confirm",
        next: { type: "call_tool", tool: "sodax_swap_cancel", args: { txHash: TX, quoteId: ID } },
      },
    });
    expect(swap({ status: "failed", funds: "returned" })).toMatchObject({ terminal: true, outcome: "cancelled" });
    expect(swap({ status: "failed", funds: "returning" })).toMatchObject({ terminal: true, outcome: "refunding" });
  });

  it("sends a swap a person must look at to the help desk, unless operators were alerted", () => {
    expect(swap({ status: "needs_support", reason: "failed", alerted: false })).toMatchObject({
      terminal: true,
      outcome: "held",
      nextAction: { type: "external", reason: "help_desk" },
    });
    expect(swap({ status: "needs_support", reason: "submit_refused", alerted: true })).toMatchObject({
      nextAction: { type: "none" },
    });
    expect(swap({ status: "needs_support", reason: "stalled", alerted: false })).toMatchObject({ outcome: "unknown" });
  });

  it("asks for the quoteId when the record is gone, keeping the hash", () => {
    expect(swap({ status: "not_found" })).toMatchObject({
      terminal: false,
      nextAction: {
        type: "provide",
        fields: [{ name: "quoteId" }],
        next: { tool: "sodax_swap_submit_and_track", args: { txHash: TX } },
      },
    });
  });
});

describe("what follows a tracked bridge", () => {
  everyDecision(bridge);

  it("uses the bridge's own tool, id and words", () => {
    expect(bridge({ status: "pending", reason: "queued", retryAfterSec: 15 })).toMatchObject({
      nextAction: { type: "call_tool", tool: "sodax_bridge_submit_and_track", args: { txHash: TX, bridgeId: ID } },
    });
    const sent = bridge({ status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX });
    expect(sent).toMatchObject({ terminal: true, outcome: "sent" });
    expect(sent.nextStep).toContain(`hub transaction ${HUB_TX}`);
    expect(sent.nextStep).toContain("Base");
    expect(sent.nextStep).not.toMatch(/\bswap\b/);
  });
});

describe("what follows a cancel", () => {
  const base = { txHash: TX, quoteId: ID, chain: ARBITRUM };
  const RESULTS: CancelResult[] = [
    { txHash: TX, quoteId: ID, status: "not_found" },
    ...(["not_submitted", "solved", "cancelled", "refunding", "not_on_hub_yet"] as const).map(reason => ({
      ...base,
      status: "not_cancellable" as const,
      reason,
    })),
    {
      ...base,
      status: "ready",
      steps: [
        { kind: "cancel", chainId: 42161, tx: { from: "0x1", to: "0x2", value: "0x0", data: "0x", chainId: "0xa4b1" } },
      ],
    },
    { ...base, status: "cancelling", cancelTxHash: "0xcc", retryAfterSec: 15 },
    { ...base, status: "cancelled", cancelTxHash: "0xcc" },
    { ...base, status: "cancel_unconfirmed", cancelTxHash: "0xcc" },
  ];

  it.each(RESULTS.map(result => [JSON.stringify(result).slice(0, 90), result] as const))("%s", (_name, result) => {
    const decision = cancelDecision(result);
    expect(nextActionSchema.safeParse(decision.nextAction).success).toBe(true);
    expect(asksToResend(decision.nextStep)).toBe(false);
    if (decision.terminal) expect(decision.outcome).toBeDefined();
  });

  it("has the wallet send the cancel, then comes back with its hash", () => {
    expect(cancelDecision(RESULTS[6])).toMatchObject({
      terminal: false,
      nextAction: {
        type: "execute",
        chain: ARBITRUM.key,
        afterSend: { tool: "sodax_swap_cancel", args: { txHash: TX, quoteId: ID }, needs: ["cancelTxHash"] },
      },
    });
  });

  it("submits a swap the service doesn't have before anything can be cancelled", () => {
    expect(cancelDecision(RESULTS[1])).toMatchObject({
      nextAction: { type: "call_tool", tool: "sodax_swap_submit_and_track", args: { txHash: TX, quoteId: ID } },
    });
  });

  it("never builds another cancel once one was sent", () => {
    for (const result of RESULTS.slice(7)) {
      const { nextAction } = cancelDecision(result);
      expect(JSON.stringify(nextAction)).not.toContain('"execute"');
    }
    expect(cancelDecision(RESULTS[9])).toMatchObject({ terminal: true, outcome: "unknown" });
  });
});
