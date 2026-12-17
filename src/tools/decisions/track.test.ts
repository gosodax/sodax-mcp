import { describe, expect, it } from "vitest";
import type { FollowState } from "../../services/shared/states.js";
import { asksToResend, contractBreaks } from "../__fixtures__/nextActionChecks.js";
import {
  ARBITRUM,
  CANCEL_RESULTS,
  CANCEL_TX,
  HUB_TX,
  ID,
  STATES,
  TX,
  trackedBridge as bridge,
  trackedSwap as swap,
} from "../__fixtures__/trackResults.js";
import type { ActionToolName, Decision } from "../nextAction.js";
import { cancelDecision } from "./swap.js";

const label = (state: FollowState) => JSON.stringify(state);

function everyDecision(decide: (state: FollowState) => Decision, from: ActionToolName) {
  it.each(STATES.map(state => [label(state), state] as const))("%s", (_name, state) => {
    const decision = decide(state);
    // Every call it names is one the tool accepts as written; a tracked result never has the wallet send.
    expect(contractBreaks(decision, { from })).toEqual([]);
    expect(decision.nextStep.length).toBeGreaterThan(20);
    expect(asksToResend(decision.nextStep)).toBe(false);
    // A result that is over says where the funds ended; one that isn't has someone to act.
    if (decision.terminal) expect(decision.outcome).toBeDefined();
    else expect(decision.nextAction.type).not.toBe("done");
  });
}

describe("what follows a tracked swap", () => {
  everyDecision(swap, "sodax_swap_submit_and_track");

  it("calls the same tool again with the full arguments while the swap waits", () => {
    const waiting = STATES.filter(s => s.status === "pending" || s.status === "in_progress");
    for (const state of waiting) {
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

  it("follows a sent cancel with the track tool, never another cancel", () => {
    const cancelling = swap({ status: "in_progress", stage: "cancelling", retryAfterSec: 15 });
    expect(cancelling).toMatchObject({
      terminal: false,
      nextAction: {
        type: "call_tool",
        tool: "sodax_swap_submit_and_track",
        args: { txHash: TX, quoteId: ID },
        afterSec: 15,
      },
    });
    expect(cancelling.nextStep).toContain("must not send another cancel");
    // As the cancel tool said: a cancel that doesn't land leaves the swap to its refund.
    expect(cancelling.nextStep).toContain("otherwise the swap will be refunded there after its deadline");
  });

  it("waits for the refund, before the deadline too, never saying it has passed", () => {
    const refunding = swap({ status: "in_progress", stage: "refunding", retryAfterSec: 15 });
    expect(refunding).toMatchObject({
      terminal: false,
      nextAction: { type: "call_tool", tool: "sodax_swap_submit_and_track", args: { txHash: TX, quoteId: ID } },
    });
    expect(refunding.nextStep).toContain("on their own after its deadline");
    expect(refunding.nextStep).not.toContain("has passed");
    expect(JSON.stringify(refunding.nextAction)).not.toContain("cancel");
  });

  it("says arrived only when the arrival is confirmed", () => {
    const confirmed = swap({ status: "delivered", arrival: "confirmed", dstTxHash: "0xdd" });
    expect(confirmed).toMatchObject({ terminal: true, outcome: "succeeded" });
    expect(confirmed.nextStep).toContain("received at least 9.9 USDC on Base (transaction 0xdd)");
    // The status carries no delivered amount: the minimum is never left to read as what arrived.
    expect(confirmed.nextStep).toContain("That is the swap's minimum; the amount delivered is in that transaction.");
    const onItsWay = swap({ status: "delivered", arrival: "final_hop" });
    expect(onItsWay).toMatchObject({ terminal: true, outcome: "sent" });
    expect(onItsWay.nextStep).not.toMatch(/\b(received|arrived|complete)\b/);
    expect(onItsWay.nextStep).toContain("if they aren't there in 15 minutes, to give the transaction hash");
    // Only a hub payout (bridge, money market) is worded as a rate-limit wait.
    expect(onItsWay.nextStep).not.toContain("rate limit");
    expect(swap({ status: "delivered", arrival: "final_hop", retryAfterSec: 15 })).toMatchObject({
      terminal: false,
      nextAction: { type: "call_tool", tool: "sodax_swap_submit_and_track" },
    });
  });

  it("offers a cancel only for funds that wait in an open intent", () => {
    const recover = swap({ status: "failed", funds: "cancel_to_recover" });
    expect(recover).toMatchObject({
      terminal: false,
      nextAction: {
        type: "ask_user",
        options: [{ label: "Cancel the swap", call: { tool: "sodax_swap_cancel", args: { txHash: TX, quoteId: ID } } }],
      },
    });
    // Unfilled, it is refunded after its deadline anyway: a cancel only makes it sooner.
    expect(recover.nextStep).toContain("on their own after its deadline");
    expect(recover.nextStep).toContain("sooner");
    expect(swap({ status: "failed", funds: "returned" })).toMatchObject({ terminal: true, outcome: "cancelled" });
    expect(swap({ status: "failed", funds: "returning" })).toMatchObject({ terminal: true, outcome: "refunding" });
  });

  it("sends a swap a person must look at to the help desk, and ends the calls", () => {
    const held = swap({ status: "needs_support", reason: "failed" });
    expect(held).toMatchObject({ terminal: true, outcome: "held", nextAction: { type: "done" } });
    expect(held.nextStep).toContain(`give the transaction hash ${TX} and this result's requestId to`);
    expect(swap({ status: "needs_support", reason: "submit_refused" })).toMatchObject({
      outcome: "held",
      nextAction: { type: "done" },
    });
    expect(swap({ status: "needs_support", reason: "stalled" })).toMatchObject({ outcome: "unknown" });
  });

  it("asks for the quoteId when the record is gone, keeping the hash", () => {
    expect(swap({ status: "not_found" })).toMatchObject({
      terminal: false,
      nextAction: {
        type: "ask_user",
        question: "What is the quoteId this swap was given when it was prepared?",
        answer: { fields: [{ name: "quoteId" }], call: { tool: "sodax_swap_submit_and_track", args: { txHash: TX } } },
      },
    });
  });

  it("says the operators were alerted when a swap stalls", () => {
    const stalled = swap({ status: "needs_support", reason: "stalled" });
    expect(stalled).toMatchObject({ terminal: true, outcome: "unknown" });
    expect(stalled.nextStep).toContain("SODAX's operators were alerted");
  });
});

describe("what follows a tracked bridge", () => {
  everyDecision(bridge, "sodax_bridge_submit_and_track");

  it("uses the bridge's own tool, id and words", () => {
    expect(bridge({ status: "pending", reason: "queued", retryAfterSec: 15 })).toMatchObject({
      nextAction: { type: "call_tool", tool: "sodax_bridge_submit_and_track", args: { txHash: TX, bridgeId: ID } },
    });
    const sent = bridge({ status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX });
    expect(sent).toMatchObject({ terminal: true, outcome: "sent" });
    expect(sent.nextStep).toContain(`hub transaction ${HUB_TX}`);
    expect(sent.nextStep).toContain("Base");
    expect(sent.nextStep).not.toMatch(/\bswap\b/);
    // The hub pays it out through Base's rate limit, and the relay doesn't wait for a used-up one to refill.
    expect(sent.nextStep).toContain("stopped by Base's rate limit");
    expect(sent.nextStep).toContain("have the delivery checked and completed");
    expect(sent.nextStep).not.toContain("on their own");
  });
});

describe("what follows a cancel", () => {
  const RESULTS = CANCEL_RESULTS;
  const SENT = ["cancelling", "cancelled"];
  /** The one result of that status (and, not cancellable, of that reason). */
  const one = (status: string, reason?: string) => {
    const found = RESULTS.find(
      each => each.status === status && (!reason || ("reason" in each && each.reason === reason)),
    );
    if (!found) throw new Error(`no ${status} result`);
    return found;
  };

  it.each(RESULTS.map(result => [JSON.stringify(result).slice(0, 90), result] as const))("%s", (_name, result) => {
    const decision = cancelDecision(result);
    expect(contractBreaks(decision, { from: "sodax_swap_cancel", sends: result.status === "ready" })).toEqual([]);
    expect(asksToResend(decision.nextStep)).toBe(false);
    if (decision.terminal) expect(decision.outcome).toBeDefined();
    expect(decision.nextStep).not.toMatch(/refunded by/);
  });

  it("keeps a sent cancel's hash in the call that asks for the right quoteId", () => {
    const decision = cancelDecision({ txHash: TX, quoteId: ID, status: "not_found", cancelTxHash: CANCEL_TX });
    expect(decision.nextAction).toMatchObject({
      type: "ask_user",
      answer: { call: { tool: "sodax_swap_cancel", args: { txHash: TX, cancelTxHash: CANCEL_TX } } },
    });
  });

  it("has the wallet send the cancel, then comes back with its hash", () => {
    expect(cancelDecision(one("ready"))).toMatchObject({
      terminal: false,
      nextAction: {
        type: "wallet_send",
        chain: ARBITRUM.key,
        confirm: { kind: "cancel", chain: ARBITRUM.key, txHash: TX },
        afterSend: { tool: "sodax_swap_cancel", args: { txHash: TX, quoteId: ID }, needs: "cancelTxHash" },
      },
    });
  });

  it("submits a swap the service doesn't have before anything can be cancelled", () => {
    expect(cancelDecision(one("not_cancellable", "not_submitted"))).toMatchObject({
      nextAction: { type: "call_tool", tool: "sodax_swap_submit_and_track", args: { txHash: TX, quoteId: ID } },
    });
  });

  it("never builds another cancel once one was sent", () => {
    for (const result of RESULTS.filter(each => SENT.includes(each.status))) {
      const { nextAction } = cancelDecision(result);
      expect(nextAction.type).not.toBe("wallet_send");
    }
  });

  it("follows a kept cancel with track, as handed over", () => {
    const decision = cancelDecision(one("cancelling"));
    expect(decision).toMatchObject({
      terminal: false,
      nextAction: {
        type: "call_tool",
        tool: "sodax_swap_submit_and_track",
        args: { txHash: TX, quoteId: ID },
        afterSec: 15,
      },
    });
    expect(decision.nextStep).toContain("handed over");
    expect(decision.nextStep).toContain("will be refunded");
    expect(decision.nextStep).not.toContain("is cancelled");
  });

  it.each(["not_submitted", "too_late"])("has track follow one with nothing to cancel yet (%s)", reason => {
    const decision = cancelDecision(one("not_cancellable", reason));
    expect(decision).toMatchObject({
      terminal: false,
      nextAction: { type: "call_tool", tool: "sodax_swap_submit_and_track", args: { txHash: TX, quoteId: ID } },
    });
    if (reason === "too_late") expect(decision.nextStep).toContain("will be refunded");
  });

  it("asks for the cancel again shortly while the intent hasn't reached the hub", () => {
    expect(cancelDecision(one("not_cancellable", "not_on_hub_yet"))).toMatchObject({
      terminal: false,
      nextAction: { type: "call_tool", tool: "sodax_swap_cancel", args: { txHash: TX, quoteId: ID }, afterSec: 30 },
    });
  });

  it.each(["solved", "cancelled", "refunding"])("ends with one there is nothing to cancel for (%s)", reason => {
    expect(cancelDecision(one("not_cancellable", reason))).toMatchObject({ terminal: true });
  });
});
