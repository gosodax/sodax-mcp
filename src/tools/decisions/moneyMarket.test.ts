import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ARBITRUM, ORPHAN_RESERVE, USDC_RESERVE, summary } from "../../services/moneyMarket/__fixtures__/reads.js";
import type { Market } from "../../services/moneyMarket/reserves.js";
import type { MmTrack } from "../../services/moneyMarket/track.js";
import type { MmAction } from "../../services/moneyMarket/types.js";
import type { FollowState } from "../../services/shared/states.js";
import { ACTION_ID, MM_LOW, MM_NON_EVM, MM_READY, USER } from "../__fixtures__/moneyMarketResults.js";
import { asksToResend, contractBreaks } from "../__fixtures__/nextActionChecks.js";
import {
  BASE,
  HUB_TX,
  ID,
  MM_ACTIONS,
  MM_STATES,
  ARBITRUM as TRACKED_CHAIN,
  TX,
  trackedMoneyMarket as tracked,
} from "../__fixtures__/trackResults.js";
import { marketsDecision, positionDecision, prepareDecision, trackDecision } from "./moneyMarket.js";

const MARKET: Market = { reserve: USDC_RESERVE, readOnly: false, chains: [] };
const READ_ONLY: Market = { reserve: ORPHAN_RESERVE, readOnly: true, chains: [] };
const position = (over: Parameters<typeof summary>[0] = {}) => ({
  chain: { key: ARBITRUM, name: "Arbitrum" },
  address: `0x${"1".repeat(40)}`,
  summary: summary(over),
});

describe("a reserve list's decision", () => {
  it("ends the call and names the tools that come next", () => {
    const decision = marketsDecision([MARKET], {});
    expect(decision).toMatchObject({ terminal: true, nextAction: { type: "done" } });
    expect(decision.nextStep).toContain("Show the user the 1 reserve:");
    expect(decision.nextStep).toContain("sodax_mm_position reads what an address already has");
    expect(decision.nextStep).toContain("sodax_mm_supply_prepare and sodax_mm_borrow_prepare");
  });

  it("says a full list leaves the per-chain figures out, and how to get them", () => {
    const { nextStep } = marketsDecision([MARKET, MARKET], {});
    expect(nextStep).toContain("are left out of a full list: call sodax_mm_markets again with a chain or a token");
    expect(nextStep).not.toContain("payout.available");
  });

  it("explains a chain's figures once a chain or a token narrowed the list", () => {
    for (const filter of [{ chain: "arbitrum" }, { token: "USDC" }]) {
      const { nextStep } = marketsDecision([MARKET], filter);
      expect(nextStep).toContain("payout.available what can be paid out to it now");
      expect(nextStep).toContain("rate limit, which every user shares");
      expect(nextStep).toContain("payoutUnread");
      expect(nextStep).not.toContain("left out of a full list");
    }
  });

  it("says a read-only reserve can't be acted on, only where one is listed", () => {
    expect(marketsDecision([MARKET, READ_ONLY], {}).nextStep).toContain("marked readOnly has no token these tools");
    expect(marketsDecision([MARKET], {}).nextStep).not.toContain("readOnly");
  });

  it("says what to try when nothing matches", () => {
    const none = marketsDecision([], { token: "NOPE" });
    expect(none.nextStep).toContain("No money market reserve matches.");
    expect(none.nextStep).toContain("sodax_resolve_token with for: moneyMarket");
    const closed = marketsDecision([], { token: "USDC", action: "borrow" });
    expect(closed.nextStep).toContain("that is open for a borrow now");
    expect(closed.nextStep).toContain("Without action, sodax_mm_markets also lists the reserves closed for it");
  });
});

describe("a position's decision", () => {
  const OWNERSHIP = "A position belongs to a chain and an address";

  it("says whose position it is, and where its actions are signed", () => {
    const decision = positionDecision(position(), 1);
    expect(decision).toMatchObject({ terminal: true, nextAction: { type: "done" } });
    expect(decision.nextStep).toContain(OWNERSHIP);
    expect(decision.nextStep).toContain("is signed on Arbitrum from this address");
    expect(decision.nextStep).toContain(
      "(sodax_mm_withdraw_prepare, sodax_mm_borrow_prepare); a repay (sodax_mm_repay_prepare) can come from any chain one starts from",
    );
    expect(decision.nextStep).toContain("Its health factor is 2.00: under 1 the position can be liquidated.");
  });

  it("says a position on a chain no action is signed on can only be read", () => {
    const { nextStep } = positionDecision({ ...position(), chain: { key: "bitcoin", name: "Bitcoin" } }, 1);
    expect(nextStep).toContain("These tools can only read a position on Bitcoin");
    expect(nextStep).not.toContain("toChain");
  });

  it("warns of a health factor close to 1, rounded down", () => {
    const { nextStep } = positionDecision(position({ healthFactor: 1.009 }), 1);
    expect(nextStep).toContain("Its health factor is 1.00: under 1 the position can be liquidated, and it is close");
  });

  it("names how far prices can fall only above 1: at or under it the position can already be liquidated", () => {
    expect(positionDecision(position({ healthFactor: 2 }), 1).nextStep).toContain(
      "Every collateral price falling by 50%",
    );
    expect(positionDecision(position({ healthFactor: 0.9 }), 1).nextStep).not.toContain("falling by");
  });

  it("says there is no health factor with no debt", () => {
    expect(positionDecision(position({ healthFactor: null }), 1).nextStep).toContain("It has no debt");
  });

  it("points to the chain supplied from when nothing is held through this one", () => {
    const { nextStep } = positionDecision(position({ rows: [] }), 0);
    expect(nextStep).toContain("no money market position through Arbitrum");
    expect(nextStep).toContain(OWNERSHIP);
    expect(nextStep).toContain("sodax_mm_position without a chain finds its positions on every chain");
  });

  it("doesn't send a 64-hex address to the read without a chain, which refuses it", () => {
    const sui = { ...position({ rows: [] }), address: `0x${"ab".repeat(32)}` };
    expect(positionDecision(sui, 0).nextStep).not.toContain("without a chain");
  });
});

describe("a prepared action's decision", () => {
  const TRACK = "sodax_mm_submit_and_track";
  const send = (quote: Parameters<typeof prepareDecision>[0]) => {
    const decision = prepareDecision(quote);
    expect(contractBreaks(decision, { sends: true })).toEqual([]);
    if (decision.nextAction.type !== "wallet_send") throw new Error("expected a wallet_send");
    return { ...decision, action: decision.nextAction };
  };

  it.each(Object.entries(MM_READY))("has the wallet send a %s, then track it by its actionId", (_name, quote) => {
    const { action, nextStep } = send(quote);
    expect(action).toMatchObject({
      chain: TRACKED_CHAIN.key,
      stepsAt: "steps",
      expiresAt: quote.expiresAt,
      confirm: { kind: "moneyMarket", action: quote.action, actionId: ACTION_ID },
      afterSend: { tool: TRACK, args: { actionId: ACTION_ID }, needs: "txHash" },
    });
    expect(nextStep).toContain(`call ${TRACK} with the actionId and its hash`);
    expect(nextStep).toContain(`Send before ${quote.expiresAt}`);
    expect(nextStep).not.toMatch(/quoteId|bridgeId|cancel/);
  });

  it("shows a supply's amount and its approve, and offers the batch", () => {
    const { action, nextStep } = send(MM_READY.supply);
    expect(nextStep).toContain("Show the user they supply 5 USDC from Arbitrum to the SODAX money market");
    expect(nextStep).toContain("The approve lets the SODAX contract that takes the tokens");
    expect(nextStep).toContain("send the steps in order, each mined before the next, or the batch");
    expect(nextStep).toContain("its hash, not the approve's, even past expiresAt");
    expect(action.batchAt).toBe("batch");
    expect(action.confirm).toMatchObject({
      send: { amount: "5", symbol: "USDC", chain: TRACKED_CHAIN.key },
      approve: { amount: "5", symbol: "USDC" },
      warnings: [],
    });
    expect(action.confirm).not.toHaveProperty("healthFactor");
  });

  it("names another position a supply or a repay goes to, in the words and in what the user confirms", () => {
    const supplied = send(MM_READY["supply, another position"]);
    expect(supplied.nextStep).toContain(
      `held in the position of ${USER} on Base (only that address can withdraw it, signing on Base, their own address: make sure they control it on Base), not in the wallet`,
    );
    expect(supplied.action.confirm).toMatchObject({
      position: { chain: "0x2105.base", address: USER },
      warnings: ["own_address_other_chain"],
    });
    const repaid = send(MM_READY["repay, another position"]);
    expect(repaid.nextStep).toContain(
      `repay 5 USDC of the money market debt of the position of 0x${"7".repeat(40)} on Base`,
    );
    expect(repaid.nextStep).not.toContain("their own address");
    expect(repaid.action.confirm).toMatchObject({ position: { address: `0x${"7".repeat(40)}` }, warnings: [] });
    expect(send(MM_READY.supply).action.confirm).not.toHaveProperty("position");
  });

  it("sends one step with no approve when the allowance covers it", () => {
    const { action, nextStep } = send(MM_READY["supply, approved"]);
    expect(nextStep).toContain("(chain id 42161) send the supply step.");
    expect(nextStep).not.toContain("approve");
    expect(action).not.toHaveProperty("batchAt");
    expect(action.confirm).not.toHaveProperty("approve");
  });

  it("shows a repay's health factor, and says a max may leave dust", () => {
    expect(send(MM_READY.repay).nextStep).toContain("health factor goes from 2.00 to 2.50");
    const { action, nextStep } = send(MM_READY["repay, max"]);
    expect(nextStep).toContain("the whole debt as read just now: interest since may leave a little dust owed");
    expect(nextStep).toContain("health factor goes from 2.00 to none (no debt)");
    expect(action.confirm).toMatchObject({ warnings: ["max_as_read"], healthFactor: { before: 2, after: null } });
  });

  it("says a supply of max is the balance as read, which a change before the send refuses", () => {
    const { action, nextStep } = send(MM_READY["supply, max"]);
    expect(nextStep).toContain("the wallet's whole balance as read just now");
    // Only a balance that falls fails the deposit.
    expect(nextStep).toContain("if it falls before the send, the deposit fails");
    expect(nextStep).not.toContain("debt");
    expect(action.confirm).toMatchObject({ warnings: ["max_as_read"] });
  });

  it("says a withdraw is a message that moves no token, and where it pays out", () => {
    const { action, nextStep } = send(MM_READY.withdraw);
    expect(nextStep).toContain(
      `Before their wallet opens, tell the user: they withdraw 5 USDC from their position, paid out on Base to ${USER} (their own address: make sure they control it on Base); their wallet on Arbitrum signs a message to their SODAX account on Sonic`,
    );
    expect(nextStep).toContain("no token leaves the wallet and it shows no amount");
    // Rounded down: 1.951 is never shown as 1.96.
    expect(nextStep).toContain("health factor goes from 2.00 to 1.95; under 1 it can be liquidated");
    expect(action.chain).toBe(TRACKED_CHAIN.key);
    expect(action.confirm).toMatchObject({
      receive: { amount: "5", symbol: "USDC", chain: BASE.key },
      recipient: USER,
      warnings: ["own_address_other_chain"],
    });
    expect(action.confirm).not.toHaveProperty("send");
  });

  it("words a step off EVM as its family's wallet sends it, with no chain id", () => {
    const { action, nextStep } = send(MM_NON_EVM["supply from Solana"]);
    expect(nextStep).toContain(
      "have their Solana wallet send the supply step: data is an unsigned v0 transaction (base64) with the user as fee payer",
    );
    expect(nextStep).not.toMatch(/chain id|approve/);
    expect(action).toMatchObject({ chain: "solana", confirm: { send: { chain: "solana" }, warnings: [] } });
  });

  it("says a payout chain's rate limit wasn't checked where it can't be read, and not otherwise", () => {
    const { action, nextStep } = send(MM_NON_EVM["withdraw to Solana"]);
    expect(nextStep).toContain(
      "SODAX holds the amount for Solana, but Solana's rate limit, which every user's payouts share, can't be read here: if it is used up, the payout can't be delivered until it refills.",
    );
    // Another family's address is never the signer's own.
    expect(action.confirm).toMatchObject({ receive: { chain: "solana" }, warnings: [] });
    expect(send(MM_READY.withdraw).nextStep).not.toContain("can't be read here");
  });

  it("says a borrow's partner fee, and puts it in the summary the user confirms", () => {
    const { action, nextStep } = send(MM_READY["borrow, partner fee"]);
    // The debt is what is borrowed, the fee included: said and confirmed apart from what is paid out.
    expect(nextStep).toContain(
      "borrow 5 USDC against their position, a debt that accrues interest, and get 4.95 USDC once a 0.05 USDC partner fee is taken from it",
    );
    expect(action.confirm).toMatchObject({
      receive: { amount: "4.95" },
      debt: { amount: "5", symbol: "USDC", chain: "0xa4b1.arbitrum" },
      partnerFee: { amount: "0.05", symbol: "USDC" },
    });
    expect(send(MM_READY.borrow).action.confirm).not.toHaveProperty("partnerFee");
  });

  it("has a NEAR wallet register the recipient's storage first, then send the withdraw", () => {
    const { action, nextStep } = send(MM_NON_EVM["withdraw on NEAR, registering the recipient"]);
    expect(nextStep).toContain(
      "have their NEAR wallet send the steps in order, each mined before the next. Each is one transaction from signerId",
    );
    expect(nextStep).toContain(
      "The first registers the recipient's storage for USDC on NEAR: a one-time deposit of 0.00125 NEAR from the user's wallet.",
    );
    expect(action.confirm).toMatchObject({ storageDeposit: { amount: "0.00125", symbol: "NEAR", chain: "near" } });
    expect(send(MM_READY.withdraw).action.confirm).not.toHaveProperty("storageDeposit");
  });

  it("says a borrow is a debt", () => {
    const { action, nextStep } = send(MM_READY.borrow);
    expect(nextStep).toContain("they borrow 5 USDC against their position, a debt that accrues interest");
    expect(action.confirm).toMatchObject({ debt: { amount: "5", symbol: "USDC" } });
    expect(nextStep).toContain("health factor goes from none (no debt) to 3.20");
    expect(action.confirm).toMatchObject({ warnings: [] });
  });

  describe("that leaves the health factor under 1.5", () => {
    it.each(Object.entries(MM_LOW))(
      "has the wallet send a %s with the warning, said before it opens",
      (_name, quote) => {
        const { action, nextStep } = send(quote);
        expect(action.confirm).toMatchObject({ warnings: expect.arrayContaining(["low_health_factor"]) });
        expect(action.confirm).toMatchObject({ healthFactor: { after: 1.499 } });
        expect(nextStep).toContain("That is under 1.5, where liquidation gets closer as prices move");
        expect(nextStep).toContain("make sure the user wants it before their wallet opens");
      },
    );

    it("says nothing of it at the line or above it", () => {
      const { action, nextStep } = send(MM_READY.borrow);
      expect(action.confirm).toMatchObject({ warnings: [] });
      expect(nextStep).not.toContain("under 1.5");
    });
  });
});

describe("what follows a tracked money market action", () => {
  const TRACK = "sodax_mm_submit_and_track";
  const ARGS = { txHash: TX, actionId: ID };
  // Without the states only an intent reports: a cancel on its way or unconfirmed, and funds going back.
  const CASES = MM_ACTIONS.flatMap(action => MM_STATES.map(state => [action, JSON.stringify(state), state] as const));
  const NO_RESEND = (action: MmAction) => `The user must not send the ${action} again.`;

  it.each(CASES)("%s %s keeps the contract", (action, _name, state) => {
    const decision = tracked(action, state);
    expect(contractBreaks(decision, { from: TRACK })).toEqual([]);
    expect(asksToResend(decision.nextStep)).toBe(false);
    if (decision.terminal) expect(decision.outcome).toBeDefined();
    else expect(decision.nextAction.type).not.toBe("done");
    expect(JSON.stringify(decision)).not.toMatch(/quoteId|bridgeId|sodax_(swap|bridge|leverage)_/);
    expect(decision.nextStep).not.toContain("money market action");
    // Nothing of it is an intent: no cancel, no fill and no funds coming back.
    expect(decision.nextStep).not.toMatch(/cancel|is filled|funds are (being )?returned/);
  });

  it("asks for the actionId when the record is gone, keeping the hash", () => {
    const decision = trackDecision({ ...ARGS, status: "not_found" });
    expect(contractBreaks(decision, { from: TRACK })).toEqual([]);
    expect(decision).toMatchObject({
      terminal: false,
      nextAction: {
        type: "ask_user",
        answer: { fields: [{ name: "actionId" }], call: { tool: TRACK, args: { txHash: TX } } },
      },
    });
    // The question goes to a person: no tool's name in it.
    expect((decision.nextAction as { question: string }).question).not.toMatch(/sodax_/);
    expect(decision.nextStep).toContain("This server has no actionId like that");
    expect(decision.nextStep).toContain("sodax_mm_supply_prepare or sodax_mm_withdraw_prepare");
    expect(decision.nextStep).toContain("can't follow the money market action");
  });

  it.each(MM_ACTIONS)("calls itself again while a %s waits, in the action's name", action => {
    const again = { terminal: false, nextAction: { type: "call_tool", tool: TRACK, args: ARGS, afterSec: 15 } };
    const unmined = tracked(action, { status: "pending", reason: "not_mined", retryAfterSec: 15 });
    expect(unmined).toMatchObject(again);
    expect(unmined.nextStep).toContain(`The ${action} transaction isn't mined on Arbitrum yet`);
    const queued = tracked(action, { status: "pending", reason: "queued", retryAfterSec: 15 });
    expect(queued).toMatchObject(again);
    expect(queued.nextStep).toContain(`The ${action} is with the SODAX relay service, waiting to be processed`);
    const relaying = tracked(action, { status: "in_progress", stage: "relaying", retryAfterSec: 15 });
    expect(relaying).toMatchObject(again);
    expect(relaying.nextStep).toContain(`The ${action} is being processed (relaying)`);
    for (const { nextStep } of [unmined, queued, relaying]) expect(nextStep).toContain(NO_RESEND(action));
  });

  it("ends a supply at the position, which shows it where the wallet won't", () => {
    const decision = tracked("supply", { status: "delivered", arrival: "confirmed", hubTxHash: HUB_TX });
    expect(decision).toMatchObject({ terminal: true, outcome: "succeeded" });
    expect(decision.nextStep).toBe(
      `The supply is complete (hub transaction ${HUB_TX}): the user's position now holds it. Tell the user sodax_mm_position with Arbitrum and the address that sent it shows it; their wallet's balance won't, as the tokens are in the pool.`,
    );
  });

  it.each(["supply", "repay"] as const)("ends a %s for another position at that position", action => {
    const decision = trackDecision({
      txHash: TX,
      actionId: ID,
      action,
      chain: TRACKED_CHAIN,
      position: { chain: BASE, address: USER },
      status: "delivered",
      arrival: "confirmed",
      hubTxHash: HUB_TX,
    });
    expect(decision).toMatchObject({ terminal: true, outcome: "succeeded" });
    expect(decision.nextStep).toContain(`sodax_mm_position with Base and ${USER}`);
    // Someone else's position, named as such: not the user's.
    expect(decision.nextStep).toContain(`the position of ${USER} on Base`);
    expect(decision.nextStep).not.toContain("the user's position");
  });

  it("ends a repay at the debt it lowered", () => {
    const decision = tracked("repay", { status: "delivered", arrival: "confirmed", hubTxHash: HUB_TX });
    expect(decision).toMatchObject({ terminal: true, outcome: "succeeded" });
    expect(decision.nextStep).toContain("The repay is complete");
    expect(decision.nextStep).toContain("the debt of the user's position is down by it");
    expect(decision.nextStep).toContain("sodax_mm_position with Arbitrum and the address that sent it");
  });

  it.each(["borrow", "withdraw"] as const)("follows a %s the hub ran until its tokens arrive", action => {
    const hop = tracked(
      action,
      { status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX, retryAfterSec: 15 },
      BASE,
    );
    expect(hop).toMatchObject({ terminal: false, nextAction: { type: "call_tool", tool: TRACK, args: ARGS } });
    expect(hop.nextStep).toContain(
      `The SODAX hub ran the ${action} (hub transaction ${HUB_TX}), and the tokens are on their way to the recipient on Base;`,
    );
    expect(hop.nextStep).toContain("to confirm they arrived");
    const unseen = tracked(action, { status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX }, BASE);
    expect(unseen).toMatchObject({ terminal: true, outcome: "sent" });
    expect(unseen.nextStep).toContain("this server can't see them arrive");
    // A payout Base's used-up rate limit stops isn't retried until it refills: support has it completed.
    expect(unseen.nextStep).toContain("stopped by Base's rate limit");
    expect(unseen.nextStep).toContain("they aren't lost");
    expect(unseen.nextStep).not.toContain("on their own");
    const arrived = tracked(action, { status: "delivered", arrival: "confirmed", dstTxHash: "0xdd" }, BASE);
    expect(arrived).toMatchObject({ terminal: true, outcome: "succeeded" });
    expect(arrived.nextStep).toBe(
      `The ${action} is complete: the recipient received the tokens on Base (transaction 0xdd).`,
    );
  });

  it("names the chain it was signed on for a payout that went back to it", () => {
    const arrived = tracked("withdraw", { status: "delivered", arrival: "confirmed", dstTxHash: "0xdd" });
    expect(arrived.nextStep).toContain("received the tokens on Arbitrum (transaction 0xdd)");
  });

  describe("when the hub ran it without the pool's event of its amount", () => {
    const REASON = { supply: "held_on_hub", repay: "held_on_hub", borrow: "failed", withdraw: "failed" } as const;
    const result = (action: MmAction, more: Partial<MmTrack> = {}): MmTrack => {
      const refused: FollowState = { status: "needs_support", reason: REASON[action] };
      return { ...ARGS, action, chain: TRACKED_CHAIN, ...refused, ...more } as MmTrack;
    };
    const stranded = { amount: "1.5", symbol: "USDC", hubWallet: `0x${"9".repeat(40)}` };

    it.each(["supply", "repay"] as const)("says what a %s left in the hub wallet, and who recovers it", action => {
      const decision = trackDecision(result(action, { stranded }));
      expect(decision).toMatchObject({
        terminal: true,
        outcome: "held",
        nextAction: { type: "done" },
      });
      expect(decision.nextStep).toBe(
        `The SODAX hub ran this ${action}'s transaction, but it can't be confirmed that the lending pool carried it out for the amount asked. The user's SODAX hub wallet (${stranded.hubWallet}) now holds 1.5 USDC, which includes whatever of the ${action} the pool didn't take. It doesn't come back by itself, and it isn't lost: SODAX support can recover it. Tell the user to give the transaction hash ${TX} and this result's requestId to the SODAX team on Discord, https://www.sodax.com/discord. ${NO_RESEND(action)}`,
      );
    });

    it("says where the funds are without an amount when the hub wallet couldn't be read", () => {
      const { nextStep } = trackDecision(result("supply"));
      expect(nextStep).toContain("Whatever of the supply the pool didn't take sits in the user's SODAX hub wallet");
      expect(nextStep).toContain("It doesn't come back by itself");
      expect(nextStep).toContain("SODAX support can recover it");
    });

    // A short payout lands here too (track.test.ts): something may have moved, so nothing says it didn't.
    it.each(["borrow", "withdraw"] as const)(
      "says a %s's payout can't be confirmed, not that nothing moved",
      action => {
        const decision = trackDecision(result(action));
        expect(decision).toMatchObject({
          terminal: true,
          outcome: "held",
          nextAction: { type: "done" },
        });
        expect(decision.nextStep).toContain(
          "it can't be confirmed that the lending pool carried it out for the amount asked",
        );
        expect(decision.nextStep).toContain(
          "What it paid out and took from the position, if anything, can't be confirmed from here: a person checks it",
        );
        expect(decision.nextStep).not.toMatch(/paid nothing|took nothing|did not carry it out/);
        // The contract's `held` must not read as funds SODAX holds here, nor as nothing having moved.
        expect(readFileSync("src/public/next-action.md", "utf8").replace(/\s+/g, " ")).toContain(
          "checks a money market action the pool can't be confirmed to have carried out",
        );
        expect(decision.nextStep).not.toContain("hub wallet");
        expect(decision.nextStep).toContain(`give the transaction hash ${TX}`);
        expect(decision.nextStep).toContain(NO_RESEND(action));
      },
    );
  });

  it("sends one that waited too long to the help desk, without saying where it stands", () => {
    const stalled = tracked("supply", { status: "needs_support", reason: "stalled" });
    expect(stalled).toMatchObject({ terminal: true, outcome: "unknown" });
    expect(stalled.nextStep).toContain("This supply is taking far longer than it should");
    expect(stalled.nextStep).toContain(`give the transaction hash ${TX}`);
  });
});
