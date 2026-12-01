import { describe, expect, it } from "vitest";
import { SODAX_HELP_DESK } from "../constants.js";
import type { BalanceResult } from "../services/shared/balance.js";
import { ACTION_ERROR_CODES, ActionError, type ActionErrorCode, RETRYABLE_CODES } from "../services/shared/errors.js";
import type { Resolution } from "../services/shared/resolver.js";
import type { CatalogToken } from "../services/shared/tokens.js";
import type { SwapQuote } from "../services/swap/quote.js";
import {
  type ToolResult,
  contractBreaks,
  unboundedAnswers,
  unboundedTopCall,
} from "./__fixtures__/nextActionChecks.js";
import { ARBITRUM, LATER, PRICE, QUOTE_ID, READY, SONIC, SUI, TX, failure } from "./__fixtures__/swapResults.js";
import type { ActionToolName, CallTool, Decision, NextAction } from "./nextAction.js";
import { balanceDecision, errorDecision, quoteDecision, resolveDecision } from "./swapDecisions.js";

const ARGS = { txHash: TX, chain: ARBITRUM.key, quoteId: QUOTE_ID };
const HELP_DESK = { nextAction: { type: "external", reason: "help_desk" }, terminal: false };
const ENDED = { nextAction: { type: "none" }, terminal: true };

/** A tool result as the decision it carries. */
const decided = (result: ToolResult) => result as unknown as Decision;
const PRE_SEND: ActionToolName[] = [
  "sodax_swap_price",
  "sodax_swap_prepare",
  "sodax_get_balance",
  "sodax_resolve_token",
];
const AFTER_SEND: ActionToolName[] = ["sodax_swap_submit_and_track", "sodax_swap_cancel"];
const failed = (code: ActionErrorCode, tool: ActionToolName, details?: Record<string, unknown>, retryable?: boolean) =>
  decided(failure(code, tool, { amount: "5", deadlineMinutes: 15 }, details, retryable));
const REJECTIONS = ["no_route", "no_liquidity", "amount_too_large", "wallet_cannot_build", "trustline_room"];
const offering = (code: ActionErrorCode, tool: ActionToolName) =>
  errorDecision(
    new ActionError(code, "No.", {
      details: { field: "txHash" },
      hint: { options: [{ label: "The other swap", args: { txHash: TX } }] },
    }),
    { tool, args: ARGS },
  );
// Every code from every tool, naming a field as its throw sites do, naming none, and offering options for it; each
// that usually passes, with the code's own advice, from a throw site that says it won't; and each of SWAP_REJECTED's
// refusals.
const ERRORS: [string, Decision][] = [...PRE_SEND, ...AFTER_SEND].flatMap(tool => [
  ...ACTION_ERROR_CODES.map((code): [string, Decision] => [`${tool} ${code}`, failed(code, tool, { field: "amount" })]),
  ...ACTION_ERROR_CODES.map((code): [string, Decision] => [`${tool} ${code}, no field`, failed(code, tool)]),
  ...ACTION_ERROR_CODES.map((code): [string, Decision] => [`${tool} ${code}, with options`, offering(code, tool)]),
  ...RETRYABLE_CODES.map((code): [string, Decision] => [
    `${tool} ${code}, won't pass`,
    failed(code, tool, { field: "amount" }, false),
  ]),
  ...REJECTIONS.map((reason): [string, Decision] => [
    `${tool} SWAP_REJECTED ${reason}`,
    failed("SWAP_REJECTED", tool, { reason }),
  ]),
]);

const token = (symbol: string, address: string): CatalogToken => ({
  symbol,
  name: symbol,
  address,
  chainKey: ARBITRUM.key,
  decimals: 6,
  hubAsset: "0x1",
  isNative: false,
});
const RESOLUTIONS: [string, Resolution][] = [
  ["resolved", { status: "resolved", chain: ARBITRUM, matchedBy: "symbol", token: token("USDC", "0x1") }],
  [
    "ambiguous",
    { status: "ambiguous", chain: ARBITRUM, query: "usdc", candidates: [token("USDC", "0x1"), token("USDC.e", "0x2")] },
  ] as [string, Resolution],
  ["not_found, nothing near", { status: "not_found", chain: ARBITRUM, query: "zzz", suggestions: [] }],
  [
    "not_found, elsewhere",
    {
      status: "not_found",
      chain: ARBITRUM,
      query: "sui",
      suggestions: [],
      otherChains: [{ chain: SUI, token: token("SUI", "0x2::sui::SUI") }],
    },
  ] as [string, Resolution],
];
const LOOKUPS: [string, Decision][] = [
  ["price", quoteDecision(PRICE)],
  ["prepare, ready", quoteDecision(READY)],
  ...RESOLUTIONS.map(([name, resolution]): [string, Decision] => [`resolve ${name}`, resolveDecision(resolution)]),
  [
    "balance",
    balanceDecision({
      chain: ARBITRUM,
      address: "0xuser",
      native: { symbol: "ETH", address: "0x0", amount: "1", baseUnits: "1" },
    } as unknown as BalanceResult),
  ],
];

const ALL = [...ERRORS, ...LOOKUPS];
// Help desk or an unavailable service: nothing this server answers moves it on.
const isHandOff = (action: NextAction) =>
  action.type === "external" && (action.reason === "help_desk" || action.reason === "service_unavailable");

describe("every decision", () => {
  it.each(ALL)("%s keeps the contract", (_, decision) => {
    expect(contractBreaks(decision)).toEqual([]);
  });

  it.each(ALL)("%s makes no unbounded call that can loop", (name, decision) => {
    const call = unboundedTopCall(decision);
    expect(call, `${name} calls ${call?.tool} unbounded`).toBeUndefined();
  });

  // Price asks for what prepare needs: a step on, never back, as prepare doesn't price.
  it.each(ALL.filter(([name]) => name !== "price"))(
    "%s bounds every call a person's answer leads back to",
    (_, decision) => {
      expect(unboundedAnswers(decision.nextAction)).toEqual([]);
    },
  );

  // After a send, a user who can't answer is sent to whoever can recover the swap, never just dropped: at once, or
  // once they can't give what a declined choice leads to either.
  it.each(
    ERRORS.filter(
      ([name, { nextAction }]) =>
        AFTER_SEND.some(tool => name.startsWith(tool)) &&
        (nextAction.type === "provide" || nextAction.type === "choose"),
    ),
  )("%s sends a user who can't answer to the help desk", (_, decision) => {
    let action: NextAction | undefined = decision.nextAction;
    while (action?.type === "choose" || action?.type === "provide") action = action.onDecline?.nextAction;
    expect(action).toEqual({ type: "external", reason: "help_desk" });
  });

  // A hand-off ends the calls: its sentence can't ask for another, and says who takes over.
  it.each(ALL.filter(([, decision]) => isHandOff(decision.nextAction)))(
    "%s hands off, never says to call again",
    (_, decision) => {
      const { nextStep, nextAction } = decision;
      expect(nextStep).not.toMatch(/\b(retry|try again|trying again|call \w+ again)\b|again in (about )?\d+ seconds/i);
      if ((nextAction as Extract<NextAction, { type: "external" }>).reason === "help_desk") {
        expect(nextStep).toContain(SODAX_HELP_DESK);
      } else {
        expect(nextStep).toMatch(/right now|for now/);
      }
    },
  );

  it.each(ERRORS.filter(([name]) => AFTER_SEND.some(tool => name.startsWith(tool))))(
    "%s keeps a sent swap going: never none, never says to send again",
    (_, decision) => {
      expect(decision.nextAction.type).not.toBe("none");
      expect(decision.nextStep).toMatch(/must not send|don't send/);
    },
  );
});

const type = (decision: Decision) => decision.nextAction.type;
const find = (name: string) => {
  const found = ALL.find(([label]) => label === name);
  if (!found) throw new Error(`no fixture ${name}`);
  return found[1];
};

describe("quoteDecision", () => {
  it("asks a price's missing addresses, then prepares the same swap", () => {
    expect(find("price").nextAction).toEqual({
      type: "provide",
      fields: [{ name: "fromAddress" }],
      next: { type: "call_tool", tool: "sodax_swap_prepare", sameArgs: true, afterSec: 0 },
    });
  });

  it("binds the confirm to the quote, then sends in order and tracks the chain's deposit once broadcast", () => {
    expect(find("prepare, ready").nextAction).toEqual({
      type: "confirm",
      summary: {
        kind: "swap",
        quoteId: QUOTE_ID,
        expiresAt: LATER,
        send: { amount: "5", symbol: "USDC", chain: ARBITRUM.key },
        receiveAtLeast: { amount: "9.9", symbol: "S", chain: SONIC.key },
        expected: { amount: "10", symbol: "S" },
        recipient: "0xuser",
        usdValue: "5.00",
        usdOut: "5.00",
        approve: { spender: "0xspender", amount: "5", symbol: "USDC" },
        warnings: ["own_address_other_chain"],
      },
      next: {
        type: "execute",
        chain: ARBITRUM.key,
        stepsAt: "steps",
        batchAt: "batch",
        waitFor: "receipt_success",
        expiresAt: LATER,
        afterSend: {
          type: "call_tool",
          tool: "sodax_swap_submit_and_track",
          args: { quoteId: QUOTE_ID },
          afterSec: 0,
          on: "broadcast",
          needs: ["txHash"],
        },
      },
    });
  });

  it.each([
    [{ usdValue: null }, ["usd_unchecked"]],
    [{ usdOut: null }, ["rate_unchecked"]],
    [{ usdValue: "60000.00" }, ["above_warn_level"]],
  ])("names the checks %o couldn't do", (fields, warnings) => {
    const quote = { ...READY, ...fields, toAddress: "0xelse" } as SwapQuote;
    const confirm = quoteDecision(quote).nextAction as Extract<NextAction, { type: "confirm" }>;
    expect(confirm.summary).toMatchObject({ warnings });
  });
});

describe("resolveDecision", () => {
  it("offers the catalog's candidates, each setting the chain and its address", () => {
    expect(find("resolve ambiguous").nextAction).toMatchObject({
      type: "choose",
      field: "query",
      options: [
        { label: "USDC on Arbitrum", args: { chain: ARBITRUM.key, query: "0x1" } },
        { label: "USDC.e on Arbitrum", args: { chain: ARBITRUM.key, query: "0x2" } },
      ],
    });
    expect(find("resolve not_found, elsewhere").nextAction).toMatchObject({
      options: [{ label: "SUI on Sui", args: { chain: "sui", query: "0x2::sui::SUI" } }],
    });
  });

  it("asks for the token when it has nothing to offer", () => {
    expect(type(find("resolve not_found, nothing near"))).toBe("provide");
  });
});

describe("errorDecision", () => {
  const option = { label: "Arbitrum", args: { fromChain: ARBITRUM.key } };

  it("offers the options a failure carries, and asks for the field when there are none", () => {
    const withOptions = errorDecision(
      new ActionError("UNSUPPORTED_SOURCE", "No.", { details: { field: "fromChain" }, hint: { options: [option] } }),
      { tool: "sodax_swap_price", args: {} },
    );
    expect(withOptions.nextAction).toEqual({
      type: "choose",
      field: "fromChain",
      options: [option],
      next: {
        type: "call_tool",
        tool: "sodax_swap_price",
        sameArgs: true,
        afterSec: 0,
        maxAttempts: 3,
        retryKey: "sodax_swap_price:ask:UNSUPPORTED_SOURCE",
        onExhausted: ENDED,
      },
    });
    expect(failed("RESTRICTED_TOKEN", "sodax_swap_prepare", { side: "to", field: "toToken" }).nextAction).toMatchObject(
      {
        type: "provide",
        fields: [{ name: "toToken" }],
      },
    );
  });

  it("asks for a pasted secret's own field again", () => {
    expect(failed("SECRET_REJECTED", "sodax_swap_submit_and_track", { field: "txHash" }).nextAction).toEqual({
      type: "external",
      reason: "secret_exposed",
      next: {
        type: "provide",
        fields: [{ name: "txHash" }],
        next: {
          type: "call_tool",
          tool: "sodax_swap_submit_and_track",
          sameArgs: true,
          afterSec: 0,
          maxAttempts: 3,
          retryKey: "sodax_swap_submit_and_track:ask:SECRET_REJECTED",
          // After a send, a bound that runs out goes to the help desk, never ends the workflow.
          onExhausted: HELP_DESK,
        },
      },
    });
  });

  it("returns an off-market price to the tool that priced it", () => {
    expect(failed("PRICE_OFF_MARKET", "sodax_swap_price", { field: "amount" }).nextAction).toMatchObject({
      next: { tool: "sodax_swap_price" },
    });
  });

  it("confirms a suggested amount, and asks for one without it", () => {
    expect(failed("AMOUNT_TOO_LOW", "sodax_swap_price", { suggestedAmount: "1.5", symbol: "USDC" }).nextAction).toEqual(
      {
        type: "confirm",
        summary: { kind: "amount", amount: "1.5", symbol: "USDC" },
        next: {
          type: "call_tool",
          tool: "sodax_swap_price",
          sameArgs: true,
          args: { amount: "1.5" },
          afterSec: 0,
          maxAttempts: 3,
          retryKey: "sodax_swap_price:ask:AMOUNT_TOO_LOW",
          onExhausted: ENDED,
        },
      },
    );
    expect(type(failed("AMOUNT_TOO_LOW", "sodax_swap_price"))).toBe("provide");
  });

  it("retries a short deadline once at 15 minutes, and hands off one already that long", () => {
    const short = errorDecision(new ActionError("DEADLINE_TOO_SHORT", "No."), {
      tool: "sodax_swap_prepare",
      args: { deadlineMinutes: 5 },
    });
    expect(short.nextAction).toMatchObject({ args: { deadlineMinutes: 15 }, maxAttempts: 1 });
    expect(short.nextStep).toBe("Call sodax_swap_prepare again with a longer deadlineMinutes, e.g. 15.");
    const long = failed("DEADLINE_TOO_SHORT", "sodax_swap_prepare");
    expect(long.nextAction).toEqual({ type: "external", reason: "service_unavailable" });
    expect(long.nextStep).not.toContain("deadlineMinutes");
  });

  it.each([
    ["no_route", "provide"],
    ["no_liquidity", "provide"],
    ["amount_too_large", "provide"],
    ["trustline_room", "external"],
    ["rejected", "none"],
  ])("moves on from SWAP_REJECTED %s with a %s", (reason, expected) => {
    expect(type(failed("SWAP_REJECTED", "sodax_swap_prepare", { reason }))).toBe(expected);
  });

  it("checks the balance a wallet couldn't build from, with the quote's canonical arguments", () => {
    const balance = { chain: "sui", address: "0xuser", token: "0x2::sui::SUI" };
    const decision = errorDecision(
      new ActionError("SWAP_REJECTED", "No.", { details: { reason: "wallet_cannot_build" }, hint: { balance } }),
      { tool: "sodax_swap_prepare", args: {} },
    );
    expect(decision.nextAction).toEqual({ type: "call_tool", tool: "sodax_get_balance", args: balance, afterSec: 0 });
  });

  it("sends a cancel built wrong to the help desk, and refuses one before anything was sent", () => {
    expect(find("sodax_swap_cancel SWAP_MISMATCH").nextAction).toEqual({ type: "external", reason: "help_desk" });
    expect(find("sodax_swap_prepare SWAP_MISMATCH")).toMatchObject({ nextAction: { type: "none" }, terminal: true });
  });

  it("hands off a failure its throw site says won't pass, whatever its code's default", () => {
    const bug = new ActionError("INTERNAL", "No.", { retryable: false, nextStep: "Don't repeat it." });
    expect(errorDecision(bug, { tool: "sodax_swap_prepare", args: {} })).toEqual({
      nextStep: "Don't repeat it.",
      nextAction: { type: "external", reason: "service_unavailable" },
      terminal: false,
    });
    // After a send, its sentence says the same: no call again.
    expect(errorDecision(bug, { tool: "sodax_swap_submit_and_track", args: {} }).nextStep).toBe(
      "Don't repeat it. The user must not send the swap again.",
    );
  });

  it("counts one call's failures together, whatever their codes", () => {
    const keyOf = (code: ActionErrorCode) => (failed(code, "sodax_swap_price").nextAction as CallTool).retryKey;
    expect(keyOf("RATE_LIMITED")).toBe(keyOf("UPSTREAM_UNAVAILABLE"));
  });

  it("never asks for an amount after a send: track and cancel take none", () => {
    expect(failed("SWAP_REJECTED", "sodax_swap_cancel", { reason: "no_liquidity" }).nextAction).toEqual({
      type: "external",
      reason: "help_desk",
    });
  });

  it("retries a failure that may pass ten times in a row, then stops", () => {
    const before = find("sodax_swap_price UPSTREAM_UNAVAILABLE").nextAction;
    const after = find("sodax_swap_submit_and_track UPSTREAM_UNAVAILABLE").nextAction;
    expect(before).toMatchObject({
      sameArgs: true,
      afterSec: 30,
      consecutive: true,
      maxAttempts: 10,
      retryKey: expect.stringMatching(/^sodax_swap_price:[0-9a-f]{16}$/),
      onExhausted: { nextAction: { type: "external", reason: "service_unavailable" }, terminal: false },
    });
    // After a send, never terminal: a later track can still answer, and the deposit may be unsubmitted.
    expect((after as CallTool).onExhausted).toEqual({
      nextAction: { type: "external", reason: "help_desk" },
      terminal: false,
    });
  });

  it("says when and how often a failure that may pass is retried, as the action does", () => {
    expect(find("sodax_swap_price UPSTREAM_UNAVAILABLE").nextStep).toBe(
      "Call sodax_swap_price again in 30 seconds with the same arguments, at most 10 times in a row. If it still fails, stop: tell the user the SODAX swap service is unavailable right now.",
    );
    const custom = new ActionError("RATE_LIMITED", "Full.", {
      nextStep: "Wait retryAfterSec seconds, then try again. sodax_swap_price still works meanwhile: it holds none.",
      details: { retryAfterSec: 40 },
    });
    expect(errorDecision(custom, { tool: "sodax_swap_prepare", args: {} })).toMatchObject({
      nextStep:
        "Wait retryAfterSec seconds, then try again. sodax_swap_price still works meanwhile: it holds none. Retry at most 10 times in a row, 40 seconds apart.",
      nextAction: { afterSec: 40, maxAttempts: 10 },
    });
  });

  it("ends a generic rejection before a send with a sentence that doesn't ask to try again", () => {
    const decision = errorDecision(new ActionError("SWAP_REJECTED", "No."), { tool: "sodax_swap_prepare", args: {} });
    expect(decision).toMatchObject({ terminal: true, nextAction: { type: "none" } });
    expect(decision.nextStep).toContain("start over");
  });

  it.each(ACTION_ERROR_CODES)("never writes back a value %s refused", code => {
    const refused = "abandon ".repeat(11).concat("about");
    for (const tool of [...PRE_SEND, ...AFTER_SEND]) {
      const decision = errorDecision(new ActionError(code, "No.", { details: { field: "query" } }), {
        tool,
        args: { query: refused, deadlineMinutes: 5 },
      });
      expect(JSON.stringify(decision)).not.toContain("abandon");
    }
  });

  it("hands off a failure whose throw site named no field", () => {
    expect(failed("INVALID_AMOUNT", "sodax_swap_price").nextAction).toEqual({
      type: "external",
      reason: "service_unavailable",
    });
  });
});
