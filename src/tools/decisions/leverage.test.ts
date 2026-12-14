import { describe, expect, it } from "vitest";
import type { CancelResult } from "../../services/shared/intent/cancel.js";
import { LEVERAGE_PRICES, LEVERAGE_READY, POSITIONS, VAULT_FACTS } from "../__fixtures__/leverageResults.js";
import { CANCEL_RESULTS } from "../__fixtures__/trackResults.js";
import { cancelDecision, positionDecision, quoteDecision, trackDecision, vaultsDecision } from "./leverage.js";

const withdrawal = (status: CancelResult["status"], reason?: string) => {
  const result = CANCEL_RESULTS.find(r => r.status === status && (!reason || ("reason" in r && r.reason === reason)));
  if (!result) throw new Error(`no ${status} fixture`);
  return cancelDecision({ ...result, operation: "withdraw" });
};

describe("the vault list", () => {
  it("names the vaults that couldn't be read, and only then", () => {
    expect(vaultsDecision(VAULT_FACTS, ["lsodaWSTETH"]).nextStep).toContain(
      "lsodaWSTETH couldn't be read right now: say so",
    );
    expect(vaultsDecision(VAULT_FACTS).nextStep).not.toContain("couldn't be read");
  });

  it("says there is none to show, rather than to show none", () => {
    const { nextStep, terminal } = vaultsDecision([]);
    expect(nextStep).toContain("There is no leverage vault to show right now");
    expect(terminal).toBe(true);
  });
});

describe("an amount with no USD price", () => {
  const unpriced = "no USD price";
  it("is said of each vault whose holdings have none, and only of those", () => {
    const none = { ...VAULT_FACTS[0], totalAssets: { amount: "120", usd: null } };
    expect(vaultsDecision([none]).nextStep).toContain(
      "No USD price now for what lsodaWEETH holds: show it in the asset only, never as $0.",
    );
    expect(vaultsDecision(VAULT_FACTS).nextStep).not.toContain(unpriced);
  });

  it("is said of each holding that has none, and only of those", () => {
    const some = POSITIONS["every chain, some"];
    const none = { ...some, rows: some.rows.map(row => ({ ...row, usd: null })) };
    expect(positionDecision(none).nextStep).toContain(
      "No USD price now for lsodaWEETH through Arbitrum: show it in the asset only, never as $0.",
    );
    expect(positionDecision(some).nextStep).not.toContain(unpriced);
  });

  it("is said of a delivered deposit's shares that have none", () => {
    const some = POSITIONS["every chain, some"].rows[0];
    const delivered = { txHash: "0xaa", quoteId: "q", status: "delivered", arrival: "confirmed", operation: "deposit" };
    const held = (usd: string | null) =>
      trackDecision({ ...delivered, held: { ...some, usd } } as Parameters<typeof trackDecision>[0]).nextStep;
    expect(held(null)).toContain(
      "worth 0.0013 weETH (no USD price for it now: show it in the asset only, never as $0)",
    );
    expect(held("4.98")).toContain("worth 0.0013 weETH (about $4.98)");
  });
});

describe("a deposit's caveats", () => {
  it.each(["price", "ready"] as const)("say the position borrows, at the %s and never for a withdraw", status => {
    const quotes = status === "price" ? LEVERAGE_PRICES : LEVERAGE_READY;
    const said = "The vault is leveraged: it holds more weETH than is deposited, the rest borrowed.";
    expect(quoteDecision(quotes.deposit).nextStep).toContain(said);
    expect(quoteDecision(quotes.withdraw).nextStep).not.toContain("leveraged");
  });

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
    const notCancellable = CANCEL_RESULTS.find(result => result.status === "not_cancellable");
    const decision = cancelDecision({
      ...notCancellable,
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
