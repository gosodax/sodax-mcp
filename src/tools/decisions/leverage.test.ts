import { describe, expect, it } from "vitest";
import type { CancelResult } from "../../services/shared/intent/cancel.js";
import { LEVERAGE_PRICES, LEVERAGE_READY } from "../__fixtures__/leverageResults.js";
import { CANCEL_RESULTS } from "../__fixtures__/trackResults.js";
import { cancelDecision, quoteDecision } from "./leverage.js";

const withdrawal = (status: CancelResult["status"], reason?: string) => {
  const result = CANCEL_RESULTS.find(r => r.status === status && (!reason || ("reason" in r && r.reason === reason)));
  if (!result) throw new Error(`no ${status} fixture`);
  return cancelDecision({ ...result, operation: "withdraw" });
};

describe("a deposit's caveats", () => {
  it("says the yield again when ready to sign, not only at the price", () => {
    expect(quoteDecision(LEVERAGE_READY.deposit).nextStep).toContain("net yield is 4.20% a year now");
  });

  it("warns of a deposit that is a large part of the vault", () => {
    const { nextStep } = quoteDecision({ ...LEVERAGE_PRICES.deposit, usdValue: "1000.00" });
    expect(nextStep).toContain("about 40% of all the vault holds ($2,500)");
    expect(quoteDecision(LEVERAGE_PRICES.deposit).nextStep).not.toContain("of all the vault holds");
  });
});

describe("a withdrawal's cancel result", () => {
  it.each([
    ["refunding", "not_cancellable", "refunding"],
    ["cancelled", "cancelled", undefined],
  ] as const)("says its shares go back to the SODAX account when %s", (_name, status, reason) => {
    const { nextStep } = withdrawal(status, reason);
    expect(nextStep).toContain("the user's SODAX account");
    expect(nextStep).not.toContain("source address");
  });

  it("keeps following one whose cancel isn't served, saying where its shares go back", () => {
    const decision = cancelDecision({
      ...CANCEL_RESULTS[1],
      reason: "not_served",
      operation: "withdraw",
    } as CancelResult);
    expect(decision.terminal).toBe(false);
    expect(decision.nextAction).toMatchObject({ type: "call_tool", tool: "sodax_leverage_submit_and_track" });
    expect(decision.nextStep).toContain("the user's SODAX account");
  });

  it("reads the shares back with the position tool, not a wallet balance", () => {
    const { nextStep } = withdrawal("cancel_unconfirmed");
    expect(nextStep).toContain("sodax_leverage_position shows whether the funds came back");
    expect(nextStep).not.toContain("sodax_get_balance");
  });
});
