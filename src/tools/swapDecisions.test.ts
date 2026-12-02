import { describe, expect, it } from "vitest";
import { SODAX_HELP_DESK } from "../constants.js";
import type { BalanceResult } from "../services/shared/balance.js";
import { ACTION_ERROR_CODES, ActionError, type ActionErrorCode, RETRYABLE_CODES } from "../services/shared/errors.js";
import type { Resolution } from "../services/shared/resolver.js";
import type { CatalogToken } from "../services/shared/tokens.js";
import type { SwapQuote } from "../services/swap/quote.js";
import { TOOL_ARGS, TOOL_FIELD, type ToolResult, contractBreaks } from "./__fixtures__/nextActionChecks.js";
import { ARBITRUM, LATER, PRICE, QUOTE_ID, READY, SONIC, SUI, TX, failure } from "./__fixtures__/swapResults.js";
import { balanceDecision, resolveDecision } from "./commonDecisions.js";
import { errorDecision } from "./errorDecisions.js";
import type { ActionToolName, Decision, NextAction } from "./nextAction.js";
import { quoteDecision } from "./swapDecisions.js";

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
  decided(failure(code, tool, TOOL_ARGS[tool], details, retryable));
const REJECTIONS = ["no_route", "no_liquidity", "amount_too_large", "wallet_cannot_build", "trustline_room"];
const offering = (code: ActionErrorCode, tool: ActionToolName) =>
  errorDecision(
    new ActionError(code, "No.", {
      details: { field: TOOL_FIELD[tool] },
      hint: { options: [{ label: "The other one", args: { [TOOL_FIELD[tool]]: TX } }] },
    }),
    { tool, args: TOOL_ARGS[tool] },
  );
type Case = [name: string, tool: ActionToolName | undefined, decision: Decision];
// Every code from every tool, naming a field as its throw sites do, naming none, and offering options for it; each
// that usually passes, with the code's own advice, from a throw site that says it won't; and each of SWAP_REJECTED's
// refusals.
const ERRORS: Case[] = [...PRE_SEND, ...AFTER_SEND].flatMap(tool => [
  ...ACTION_ERROR_CODES.map((code): Case => [`${tool} ${code}`, tool, failed(code, tool, { field: TOOL_FIELD[tool] })]),
  ...ACTION_ERROR_CODES.map((code): Case => [`${tool} ${code}, no field`, tool, failed(code, tool)]),
  ...ACTION_ERROR_CODES.map((code): Case => [`${tool} ${code}, with options`, tool, offering(code, tool)]),
  ...RETRYABLE_CODES.map(
    (code): Case => [`${tool} ${code}, won't pass`, tool, failed(code, tool, { field: TOOL_FIELD[tool] }, false)],
  ),
  ...REJECTIONS.map(
    (reason): Case => [`${tool} SWAP_REJECTED ${reason}`, tool, failed("SWAP_REJECTED", tool, { reason })],
  ),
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
const LOOKUPS: Case[] = [
  ["price", undefined, quoteDecision(PRICE)],
  ["prepare, ready", undefined, quoteDecision(READY)],
  ...RESOLUTIONS.map(([name, resolution]): Case => [`resolve ${name}`, undefined, resolveDecision(resolution)]),
  [
    "balance",
    undefined,
    balanceDecision({
      chain: ARBITRUM,
      address: "0xuser",
      native: { symbol: "ETH", address: "0x0", amount: "1", baseUnits: "1" },
    } as unknown as BalanceResult),
  ],
];

const ALL = [...ERRORS, ...LOOKUPS];
const SENT_ERRORS = ERRORS.filter(([, tool]) => tool && AFTER_SEND.includes(tool));

describe("every decision", () => {
  it.each(ALL)("%s keeps the contract", (name, from, decision) => {
    expect(contractBreaks(decision, { from, sends: name === "prepare, ready" })).toEqual([]);
  });

  it.each(ERRORS)("%s never has the wallet send anything", (_, _tool, decision) => {
    expect(decision.nextAction.type).not.toBe("wallet_send");
  });

  // A failure that ends the calls can't ask for another in its sentence; after a send it says who takes over.
  it.each(ERRORS.filter(([, , decision]) => decision.terminal))(
    "%s ends, never says to call again",
    (_, tool, decision) => {
      expect(decision.nextStep).not.toMatch(/\b(call \w+ again)\b|again in (about )?\d+ seconds/i);
      if (tool && AFTER_SEND.includes(tool) && decision.outcome === "unknown") {
        expect(decision.nextStep).toMatch(new RegExp(`${SODAX_HELP_DESK}|must not send`));
      }
    },
  );

  it.each(SENT_ERRORS)("%s never says to send a sent swap again", (_, _tool, decision) => {
    expect(decision.nextStep).toMatch(/must not send|don't send/);
    // Over for these tools, never over for the swap: where its funds are isn't known here.
    if (decision.terminal) expect(decision.outcome).toBe("unknown");
  });
});

const type = (decision: Decision) => decision.nextAction.type;
const find = (name: string) => {
  const found = ALL.find(([label]) => label === name);
  if (!found) throw new Error(`no fixture ${name}`);
  return found[2];
};

describe("quoteDecision", () => {
  it("asks a price's missing addresses, then prepares the same swap with its canonical arguments", () => {
    expect(find("price").nextAction).toEqual({
      type: "ask_user",
      question: "What is your wallet address on Arbitrum?",
      answer: {
        fields: [{ name: "fromAddress" }],
        call: {
          tool: "sodax_swap_prepare",
          args: { fromChain: ARBITRUM.key, fromToken: "0xusdc", toChain: SONIC.key, toToken: "0xs", amount: "5" },
        },
      },
    });
  });

  it("binds the confirm to the quote, then sends in order and tracks the chain's deposit once broadcast", () => {
    expect(find("prepare, ready")).toMatchObject({ terminal: false });
    expect(find("prepare, ready").nextAction).toEqual({
      type: "wallet_send",
      chain: ARBITRUM.key,
      stepsAt: "steps",
      batchAt: "batch",
      confirm: {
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
      expiresAt: LATER,
      afterSend: { tool: "sodax_swap_submit_and_track", args: { quoteId: QUOTE_ID }, needs: "txHash" },
    });
  });

  it.each([
    [{ usdValue: null }, ["usd_unchecked"]],
    [{ usdOut: null }, ["rate_unchecked"]],
    [{ usdValue: "60000.00" }, ["above_warn_level"]],
  ])("names the checks %o couldn't do", (fields, warnings) => {
    const quote = { ...READY, ...fields, toAddress: "0xelse" } as SwapQuote;
    const send = quoteDecision(quote).nextAction as Extract<NextAction, { type: "wallet_send" }>;
    expect(send.confirm).toMatchObject({ warnings });
  });
});

describe("resolveDecision", () => {
  it("offers the catalog's candidates, each a complete lookup of its chain and address", () => {
    const lookup = (chain: string, query: string) => ({
      tool: "sodax_resolve_token",
      args: { for: "swap", chain, query },
    });
    expect(find("resolve ambiguous").nextAction).toEqual({
      type: "ask_user",
      question: "Which token do you mean?",
      options: [
        { label: "USDC on Arbitrum", call: lookup(ARBITRUM.key, "0x1") },
        { label: "USDC.e on Arbitrum", call: lookup(ARBITRUM.key, "0x2") },
      ],
    });
    expect(find("resolve not_found, elsewhere").nextAction).toMatchObject({
      options: [{ label: "SUI on Sui", call: lookup("sui", "0x2::sui::SUI") }],
    });
    expect(resolveDecision(RESOLUTIONS[1][1], "bridge").nextAction).toMatchObject({
      options: [{ call: { args: { for: "bridge" } } }, { call: { args: { for: "bridge" } } }],
    });
  });

  it("asks for the chain and token when it has nothing to offer", () => {
    expect(find("resolve not_found, nothing near").nextAction).toMatchObject({
      type: "ask_user",
      answer: { fields: [{ name: "chain" }, { name: "query" }], call: { tool: "sodax_resolve_token" } },
    });
  });
});

describe("errorDecision", () => {
  it("builds another cancel after one that reverted, instead of asking for a hash that cancelled nothing", () => {
    const reverted = new ActionError("INVALID_TX_HASH", "That cancel failed on Arbitrum.", {
      nextStep: "Nothing was cancelled, only gas was spent: call sodax_swap_cancel again without cancelTxHash.",
      details: { field: "cancelTxHash", reason: "reverted" },
    });
    const args = { txHash: TX, quoteId: QUOTE_ID, cancelTxHash: `0x${"c".repeat(64)}` };
    const decision = errorDecision(reverted, { tool: "sodax_swap_cancel", args });
    expect(decision).toMatchObject({
      terminal: false,
      nextAction: { type: "call_tool", tool: "sodax_swap_cancel", args: { txHash: TX, quoteId: QUOTE_ID } },
    });
    expect(decision.nextAction).not.toHaveProperty("args.cancelTxHash");
  });

  it("lets the user prepare again after a swap transaction that reverted, and says no word of not sending", () => {
    const reverted = new ActionError("INVALID_TX_HASH", "That transaction failed on Arbitrum.", {
      nextStep: "If it is the swap's transaction, nothing left the wallet but gas: the user can prepare a new swap.",
      details: { field: "txHash", reason: "reverted" },
    });
    const { nextStep } = errorDecision(reverted, {
      tool: "sodax_swap_submit_and_track",
      args: { txHash: TX, quoteId: QUOTE_ID },
    });
    expect(nextStep).not.toContain("must not send");
  });

  const option = { label: "Arbitrum", args: { fromChain: ARBITRUM.key } };
  const PRICE_ARGS = TOOL_ARGS.sodax_swap_price;

  it("offers the options a failure carries, each the same call with its args, and asks for the field without", () => {
    const withOptions = errorDecision(
      new ActionError("UNSUPPORTED_SOURCE", "No.", { details: { field: "fromChain" }, hint: { options: [option] } }),
      { tool: "sodax_swap_price", args: PRICE_ARGS },
    );
    expect(withOptions).toMatchObject({ terminal: false });
    expect(withOptions.nextAction).toEqual({
      type: "ask_user",
      question: "Which chain do you mean?",
      options: [
        { label: "Arbitrum", call: { tool: "sodax_swap_price", args: { ...PRICE_ARGS, fromChain: ARBITRUM.key } } },
      ],
    });
    const { toToken: _asked, ...rest } = TOOL_ARGS.sodax_swap_prepare;
    expect(failed("RESTRICTED_TOKEN", "sodax_swap_prepare", { side: "to", field: "toToken" }).nextAction).toEqual({
      type: "ask_user",
      question: "What is the token to receive?",
      // The field asked for is left out of the call: the user's answer is the only value for it.
      answer: { fields: [{ name: "toToken" }], call: { tool: "sodax_swap_prepare", args: rest } },
    });
  });

  it("asks for a pasted secret's own field again, and never hands it back", () => {
    const secret = "abandon ".repeat(11).concat("about");
    const decision = errorDecision(new ActionError("SECRET_REJECTED", "No.", { details: { field: "fromAddress" } }), {
      tool: "sodax_swap_prepare",
      args: { ...TOOL_ARGS.sodax_swap_prepare, fromAddress: secret },
    });
    const { fromAddress: _secret, ...rest } = TOOL_ARGS.sodax_swap_prepare;
    expect(decision.nextAction).toEqual({
      type: "ask_user",
      question: "What is your wallet address on the source chain?",
      answer: { fields: [{ name: "fromAddress" }], call: { tool: "sodax_swap_prepare", args: rest } },
    });
    expect(failed("SECRET_REJECTED", "sodax_swap_submit_and_track", { field: "txHash" }).nextAction).toMatchObject({
      answer: { fields: [{ name: "txHash" }], call: { args: { quoteId: QUOTE_ID } } },
    });
  });

  it("returns an off-market price to the tool that priced it", () => {
    expect(failed("PRICE_OFF_MARKET", "sodax_swap_price", { field: "amount" }).nextAction).toMatchObject({
      answer: { fields: [{ name: "amount" }], call: { tool: "sodax_swap_price" } },
    });
  });

  it("offers a suggested amount as the same call with it, and asks for one without it", () => {
    expect(failed("AMOUNT_TOO_LOW", "sodax_swap_price", { suggestedAmount: "1.5", symbol: "USDC" }).nextAction).toEqual(
      {
        type: "ask_user",
        question: "Do you want to swap 1.5 USDC instead?",
        options: [{ label: "1.5 USDC", call: { tool: "sodax_swap_price", args: { ...PRICE_ARGS, amount: "1.5" } } }],
      },
    );
    expect(failed("AMOUNT_TOO_LOW", "sodax_swap_price").nextAction).toMatchObject({
      type: "ask_user",
      answer: { fields: [{ name: "amount" }] },
    });
  });

  it("retries a short deadline at 15 minutes, and ends one already that long", () => {
    const args = { ...TOOL_ARGS.sodax_swap_prepare, deadlineMinutes: 5 };
    const short = errorDecision(new ActionError("DEADLINE_TOO_SHORT", "No."), { tool: "sodax_swap_prepare", args });
    expect(short.nextAction).toEqual({
      type: "call_tool",
      tool: "sodax_swap_prepare",
      args: { ...args, deadlineMinutes: 15 },
      afterSec: 0,
    });
    expect(short.nextStep).toBe("Call sodax_swap_prepare again with a longer deadlineMinutes, e.g. 15.");
    // The retry's own failure can't ask for a third: at the default the branch isn't taken.
    const long = failed("DEADLINE_TOO_SHORT", "sodax_swap_prepare");
    expect(long).toMatchObject({ nextAction: { type: "done" }, terminal: true });
    expect(long.nextStep).not.toContain("deadlineMinutes");
  });

  it.each([
    ["no_route", "ask_user"],
    ["no_liquidity", "ask_user"],
    ["amount_too_large", "ask_user"],
    ["trustline_room", "ask_user"],
    ["rejected", "done"],
  ])("moves on from SWAP_REJECTED %s with a %s", (reason, expected) => {
    expect(type(failed("SWAP_REJECTED", "sodax_swap_prepare", { reason }))).toBe(expected);
  });

  it("asks for another amount, and optionally another token, when a swap has no route", () => {
    const { amount: _asked, ...rest } = TOOL_ARGS.sodax_swap_prepare;
    expect(failed("SWAP_REJECTED", "sodax_swap_prepare", { reason: "no_route" }).nextAction).toMatchObject({
      // toToken stays in the call: it's replaced only if the user names another.
      answer: { fields: [{ name: "amount" }, { name: "toToken", optional: true }], call: { args: rest } },
    });
  });

  it("makes the same call again once the user has set their wallet up", () => {
    expect(failed("SWAP_REJECTED", "sodax_swap_prepare", { reason: "trustline_room" }).nextAction).toMatchObject({
      type: "ask_user",
      retry: { tool: "sodax_swap_prepare", args: TOOL_ARGS.sodax_swap_prepare },
    });
    for (const code of ["DESTINATION_NOT_READY", "API_KEY_REQUIRED", "QUOTE_KEY_MISMATCH"] as const) {
      expect(failed(code, "sodax_swap_prepare").nextAction).toMatchObject({
        type: "ask_user",
        retry: { tool: "sodax_swap_prepare", args: TOOL_ARGS.sodax_swap_prepare },
      });
    }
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
    const cancel = find("sodax_swap_cancel SWAP_MISMATCH");
    expect(cancel).toMatchObject({ nextAction: { type: "done", outcome: "unknown" }, terminal: true });
    expect(cancel.nextStep).toContain(SODAX_HELP_DESK);
    const prepare = find("sodax_swap_prepare SWAP_MISMATCH");
    expect(prepare).toMatchObject({ nextAction: { type: "done" }, terminal: true });
    expect(prepare.outcome).toBeUndefined();
  });

  it("ends a failure its throw site says won't pass, whatever its code's default", () => {
    const bug = new ActionError("INTERNAL", "No.", { retryable: false, nextStep: "Don't repeat it." });
    expect(errorDecision(bug, { tool: "sodax_swap_prepare", args: {} })).toEqual({
      nextStep: "Don't repeat it.",
      nextAction: { type: "done" },
      terminal: true,
    });
    // After a send, its sentence says the same: no call again.
    expect(errorDecision(bug, { tool: "sodax_swap_submit_and_track", args: {} }).nextStep).toBe(
      "Don't repeat it. The user must not send the swap again.",
    );
  });

  it("never asks for an amount after a send: track and cancel take none", () => {
    const decision = failed("SWAP_REJECTED", "sodax_swap_cancel", { reason: "no_liquidity" });
    expect(decision).toMatchObject({ nextAction: { type: "done", outcome: "unknown" }, terminal: true });
    expect(decision.nextStep).toContain(SODAX_HELP_DESK);
  });

  it("retries a failure that may pass with the same call and its full arguments, counting nothing", () => {
    expect(find("sodax_swap_price UPSTREAM_UNAVAILABLE")).toMatchObject({ terminal: false });
    expect(find("sodax_swap_price UPSTREAM_UNAVAILABLE").nextAction).toEqual({
      type: "call_tool",
      tool: "sodax_swap_price",
      args: PRICE_ARGS,
      afterSec: 30,
    });
    // After a send, never terminal: a later track can still answer, and the deposit may be unsubmitted.
    expect(find("sodax_swap_submit_and_track UPSTREAM_UNAVAILABLE")).toMatchObject({
      terminal: false,
      nextAction: {
        type: "call_tool",
        tool: "sodax_swap_submit_and_track",
        args: TOOL_ARGS.sodax_swap_submit_and_track,
        afterSec: 30,
      },
    });
  });

  it("says when a failure that may pass is retried, as the action does, and what to do if it keeps failing", () => {
    expect(find("sodax_swap_price UPSTREAM_UNAVAILABLE").nextStep).toBe(
      "Call sodax_swap_price again in 30 seconds with the same arguments. If it keeps failing, stop: tell the user the SODAX swap service is unavailable right now.",
    );
    expect(find("sodax_swap_submit_and_track UPSTREAM_UNAVAILABLE").nextStep).toBe(
      `Call sodax_swap_submit_and_track again in 30 seconds with the same arguments, and don't send the swap again meanwhile. If it keeps failing, stop: tell the user this server can't follow the swap right now, that they must not send it again, and to give the swap's transaction hash and this result's requestId to ${SODAX_HELP_DESK}.`,
    );
    const custom = new ActionError("RATE_LIMITED", "Full.", {
      nextStep: "Wait retryAfterSec seconds, then try again. sodax_swap_price still works meanwhile: it holds none.",
      details: { retryAfterSec: 40 },
    });
    expect(errorDecision(custom, { tool: "sodax_swap_prepare", args: {} })).toMatchObject({
      nextStep:
        "Wait retryAfterSec seconds, then try again. sodax_swap_price still works meanwhile: it holds none. To retry, call sodax_swap_prepare again in 40 seconds with the same arguments.",
      nextAction: { afterSec: 40 },
    });
  });

  it("ends a failure that may pass once this server has retried it long enough, before and after a send", () => {
    const down = new ActionError("UPSTREAM_UNAVAILABLE", "Down.");
    const prepare = (failingForMs: number) =>
      errorDecision(down, { tool: "sodax_swap_prepare", args: {}, failingForMs });
    expect(prepare(3 * 60_000 - 1)).toMatchObject({ terminal: false, nextAction: { type: "call_tool" } });
    expect(prepare(3 * 60_000)).toMatchObject({ terminal: true, nextAction: { type: "done" } });
    const track = (failingForMs: number) =>
      errorDecision(down, { tool: "sodax_swap_submit_and_track", args: {}, failingForMs });
    expect(track(3 * 60_000)).toMatchObject({ terminal: false });
    const ended = track(30 * 60_000);
    expect(ended).toMatchObject({ terminal: true, outcome: "unknown", nextAction: { type: "done" } });
    expect(ended.nextStep).toContain("must not send it again");
  });

  it("ends a generic rejection before a send with a sentence that doesn't ask to try again", () => {
    const decision = errorDecision(new ActionError("SWAP_REJECTED", "No."), { tool: "sodax_swap_prepare", args: {} });
    expect(decision).toMatchObject({ terminal: true, nextAction: { type: "done" } });
    expect(decision.nextStep).toContain("start over");
  });

  it.each(ACTION_ERROR_CODES)("never writes back a value that reads as a secret, whatever %s refused", code => {
    const refused = "abandon ".repeat(11).concat("about");
    for (const tool of [...PRE_SEND, ...AFTER_SEND]) {
      const decision = errorDecision(new ActionError(code, "No.", { details: { field: "query" } }), {
        tool,
        args: { query: refused, deadlineMinutes: 5 },
      });
      expect(JSON.stringify(decision)).not.toContain("abandon");
    }
  });

  it("ends a failure whose throw site named no field", () => {
    expect(failed("INVALID_AMOUNT", "sodax_swap_price")).toMatchObject({
      nextAction: { type: "done" },
      terminal: true,
    });
  });
});
