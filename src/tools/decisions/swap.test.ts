import { describe, expect, it } from "vitest";
import { SODAX_HELP_DESK, SWAP_HELP } from "../../constants.js";
import type { BalanceResult } from "../../services/shared/balance.js";
import {
  ACTION_ERROR_CODES,
  ActionError,
  type ActionErrorCode,
  RETRYABLE_CODES,
} from "../../services/shared/errors.js";
import { type Recovery, ask, callAgain, pickOr } from "../../services/shared/recovery.js";
import type { Resolution } from "../../services/shared/resolver.js";
import type { CatalogToken } from "../../services/shared/tokens.js";
import type { SwapQuote } from "../../services/swap/quote.js";
import { TOOL_ARGS, TOOL_FIELD, type ToolResult, contractBreaks } from "../__fixtures__/nextActionChecks.js";
import { ARBITRUM, LATER, PRICE, QUOTE_ID, READY, SONIC, SUI, TX, failure } from "../__fixtures__/swapResults.js";
import { allInputs, decideError } from "../__fixtures__/toolInputs.js";
import type { ActionToolName, Decision, NextAction } from "../nextAction.js";
import { balanceDecision, resolveDecision } from "./common.js";
import { quoteDecision } from "./swap.js";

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
  decideError(
    new ActionError(code, "No.", {
      details: { field: TOOL_FIELD[tool] },
      recovery: pickOr(TOOL_FIELD[tool], [{ label: "The other one", args: { [TOOL_FIELD[tool]]: TX } }]),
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
      question: "Do you want to go ahead? If so, what is your wallet address on Arbitrum?",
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
  const PRICE_ARGS = TOOL_ARGS.sodax_swap_price;
  const PREPARE_ARGS = TOOL_ARGS.sodax_swap_prepare;
  const TRACK_ARGS = TOOL_ARGS.sodax_swap_submit_and_track;
  const failing = (error: ActionError, tool: ActionToolName, args = TOOL_ARGS[tool]) =>
    decideError(error, { tool, args });

  it("builds another cancel after one that reverted, instead of asking for a hash that cancelled nothing", () => {
    const reverted = new ActionError("INVALID_TX_HASH", "That cancel failed on Arbitrum.", {
      details: { field: "cancelTxHash", reason: "reverted" },
      recovery: callAgain({ omit: ["cancelTxHash"] }),
    });
    const args = { txHash: TX, quoteId: QUOTE_ID, cancelTxHash: `0x${"c".repeat(64)}` };
    const decision = failing(reverted, "sodax_swap_cancel", args);
    expect(decision).toMatchObject({
      terminal: false,
      nextAction: { type: "call_tool", tool: "sodax_swap_cancel", args: { txHash: TX, quoteId: QUOTE_ID } },
    });
    expect(decision.nextAction).not.toHaveProperty("args.cancelTxHash");
    expect(decision.nextStep).toBe(
      "That cancel failed on Arbitrum. Call sodax_swap_cancel again without cancelTxHash. The user must not send the swap again.",
    );
    // The swap itself was sent: that stands.
    expect(decision.nextStep).toContain("must not send the swap again");
  });

  it("says no word of not sending after the swap's own transaction failed on chain: it moved nothing", () => {
    const reverted = new ActionError("INVALID_TX_HASH", "That transaction failed on Arbitrum.", {
      details: { field: "txHash", reason: "reverted" },
      recovery: ask("txHash"),
      nothingSent: true,
    });
    const decision = failing(reverted, "sodax_swap_submit_and_track");
    expect(decision.nextStep).not.toContain("must not send");
    expect(decision.nextAction).toMatchObject({ type: "ask_user", answer: { fields: [{ name: "txHash" }] } });
  });

  it("offers the choices a failure carries, each the same call changed, and asks for the field without any", () => {
    const withChoices = failing(
      new ActionError("UNSUPPORTED_SOURCE", "No.", {
        recovery: pickOr("fromChain", [{ label: "Arbitrum", args: { fromChain: ARBITRUM.key } }]),
      }),
      "sodax_swap_price",
    );
    expect(withChoices.nextAction).toEqual({
      type: "ask_user",
      question: "Which chain do you mean?",
      options: [
        { label: "Arbitrum", call: { tool: "sodax_swap_price", args: { ...PRICE_ARGS, fromChain: ARBITRUM.key } } },
      ],
    });
    const { toToken: _asked, ...rest } = PREPARE_ARGS;
    expect(
      failing(new ActionError("RESTRICTED_TOKEN", "No.", { recovery: pickOr("toToken", []) }), "sodax_swap_prepare")
        .nextAction,
    ).toEqual({
      type: "ask_user",
      question: "What is the token to receive?",
      // The field asked for is left out of the call: the user's answer is the only value for it.
      answer: { fields: [{ name: "toToken" }], call: { tool: "sodax_swap_prepare", args: rest } },
    });
  });

  it("changes a token and its chain together when a choice names both", () => {
    const decision = failing(
      new ActionError("UNKNOWN_TOKEN", "No.", {
        recovery: pickOr("toToken", [{ label: "USDC on Sonic", args: { toChain: SONIC.key, toToken: "0x29" } }]),
      }),
      "sodax_swap_price",
    );
    expect(decision.nextAction).toMatchObject({
      options: [{ call: { args: { ...PRICE_ARGS, toChain: SONIC.key, toToken: "0x29" } } }],
    });
  });

  it("asks for an address a prepare can leave out, though the call doesn't carry it", () => {
    const { fromAddress: _missing, ...args } = PREPARE_ARGS;
    const decision = failing(
      new ActionError("INVALID_ADDRESS", "No.", { recovery: ask("fromAddress") }),
      "sodax_swap_prepare",
      args,
    );
    expect(decision.nextAction).toEqual({
      type: "ask_user",
      question: "What is your wallet address on the source chain?",
      answer: { fields: [{ name: "fromAddress" }], call: { tool: "sodax_swap_prepare", args } },
    });
  });

  it("asks for a pasted secret's own field again, and never hands it back", () => {
    const secret = "abandon ".repeat(11).concat("about");
    const decision = failing(
      new ActionError("SECRET_REJECTED", "No.", { details: { field: "fromAddress" }, recovery: ask("fromAddress") }),
      "sodax_swap_prepare",
      { ...PREPARE_ARGS, fromAddress: secret },
    );
    const { fromAddress: _secret, ...rest } = PREPARE_ARGS;
    expect(decision.nextAction).toEqual({
      type: "ask_user",
      question: "What is your wallet address on the source chain?",
      answer: { fields: [{ name: "fromAddress" }], call: { tool: "sodax_swap_prepare", args: rest } },
    });
    expect(JSON.stringify(decision)).not.toContain("abandon");
  });

  it("offers a suggested amount as the same call with it", () => {
    const decision = failing(
      new ActionError("AMOUNT_TOO_LOW", "No.", {
        recovery: pickOr(
          "amount",
          [{ label: "1.5 USDC", args: { amount: "1.5" } }],
          "Do you want to swap 1.5 USDC instead?",
        ),
      }),
      "sodax_swap_price",
    );
    expect(decision.nextAction).toEqual({
      type: "ask_user",
      question: "Do you want to swap 1.5 USDC instead?",
      options: [{ label: "1.5 USDC", call: { tool: "sodax_swap_price", args: { ...PRICE_ARGS, amount: "1.5" } } }],
    });
  });

  it("prepares again at the deadline it is told, at once", () => {
    const args = { ...PREPARE_ARGS, deadlineMinutes: 5 };
    const short = failing(
      new ActionError("DEADLINE_TOO_SHORT", "That deadline leaves too little time to send the swap.", {
        recovery: callAgain({ set: { deadlineMinutes: 15 } }),
      }),
      "sodax_swap_prepare",
      args,
    );
    expect(short.nextAction).toEqual({
      type: "call_tool",
      tool: "sodax_swap_prepare",
      args: { ...args, deadlineMinutes: 15 },
      afterSec: 0,
    });
    expect(short.nextStep).toBe(
      "That deadline leaves too little time to send the swap. Call sodax_swap_prepare again with deadlineMinutes set to 15.",
    );
  });

  it("waits as long as a failure names, up to an hour, and the default when it names none", () => {
    const waited = (retryAfterSec?: unknown) =>
      failing(new ActionError("RATE_LIMITED", "Busy.", { details: { retryAfterSec } }), "sodax_swap_price").nextAction;
    expect(waited(900)).toMatchObject({ type: "call_tool", afterSec: 900 });
    expect(waited(7200)).toMatchObject({ afterSec: 3600 });
    expect(waited(undefined)).toMatchObject({ afterSec: 30 });
  });

  it.each<[string, Recovery | undefined, NextAction["type"]]>([
    ["asked for", ask("amount", { name: "toToken", optional: true }), "ask_user"],
    ["the user's to see to", { kind: "user_acts", question: "Can you raise it?", after: "resume" }, "ask_user"],
    ["nothing to try", undefined, "done"],
  ])("moves on from a refusal with %s as a %s", (_name, recovery, expected) => {
    expect(type(failing(new ActionError("SWAP_REJECTED", "No.", { recovery }), "sodax_swap_prepare"))).toBe(expected);
  });

  it("asks for another amount, and optionally another token, keeping the token it has", () => {
    const { amount: _asked, ...rest } = PREPARE_ARGS;
    const decision = failing(
      new ActionError("SWAP_REJECTED", "No.", { recovery: ask("amount", { name: "toToken", optional: true }) }),
      "sodax_swap_prepare",
    );
    expect(decision.nextAction).toMatchObject({
      // toToken stays in the call: it's replaced only if the user names another.
      answer: { fields: [{ name: "amount" }, { name: "toToken", optional: true }], call: { args: rest } },
    });
  });

  it("makes the same call again once the user has seen to what only they can", () => {
    const trustline = new ActionError("SWAP_REJECTED", "No.", {
      recovery: { kind: "user_acts", question: "Can you raise it?", after: "resume" },
    });
    expect(failing(trustline, "sodax_swap_prepare").nextAction).toMatchObject({
      type: "ask_user",
      retry: { tool: "sodax_swap_prepare", args: PREPARE_ARGS },
    });
    for (const code of ["DESTINATION_NOT_READY", "API_KEY_REQUIRED", "QUOTE_KEY_MISMATCH"] as const) {
      expect(failed(code, "sodax_swap_prepare").nextAction).toMatchObject({
        type: "ask_user",
        retry: { tool: "sodax_swap_prepare", args: PREPARE_ARGS },
      });
    }
  });

  it("checks the balance a wallet couldn't build from, with the quote's canonical arguments", () => {
    const balance = { chain: "sui", address: "0xuser", token: "0x2::sui::SUI" };
    const decision = failing(
      new ActionError("SWAP_REJECTED", "No.", {
        recovery: { kind: "call", target: { tool: "balance", args: balance } },
      }),
      "sodax_swap_prepare",
      {},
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
    const bug = new ActionError("INTERNAL", "No.", { retryable: false, explain: "It builds the same way each time." });
    expect(failing(bug, "sodax_swap_prepare", {})).toEqual({
      nextStep: `No. It builds the same way each time. Calling again won't help: tell the user. ${SWAP_HELP}`,
      nextAction: { type: "done" },
      terminal: true,
    });
    // After a send, the hand-off says the same: no call again, nothing sent again.
    const sent = failing(bug, "sodax_swap_submit_and_track", {});
    expect(sent).toMatchObject({ terminal: true, outcome: "unknown" });
    expect(sent.nextStep).toContain("must not send it again");
  });

  it("ends a retry its throw site says won't pass: a retry only of what may", () => {
    const decision = failing(
      new ActionError("UPSTREAM_UNAVAILABLE", "No.", { retryable: false, recovery: { kind: "retry" } }),
      "sodax_swap_price",
    );
    expect(decision).toMatchObject({ terminal: true, nextAction: { type: "done" } });
  });

  // After a send nothing prepares or sends again, nor changes what was sent, whichever way a recovery asks for it.
  it.each<[string, Recovery]>([
    ["asking for an amount", ask("amount")],
    ["offering another token", pickOr("toToken", [{ label: "USDC", args: { toToken: "0x1" } }])],
    ["changing the amount", callAgain({ set: { amount: "2" } })],
    ["a choice that sets the recipient", pickOr("txHash", [{ label: "Another", args: { toAddress: "0x1" } }])],
  ])("never ends in a new swap after a send: %s", (_name, recovery) => {
    for (const tool of AFTER_SEND) {
      const decision = failing(new ActionError("SWAP_REJECTED", "No.", { recovery }), tool);
      expect(decision).toMatchObject({ terminal: true, nextAction: { type: "done", outcome: "unknown" } });
      expect(decision.nextStep).toContain(SODAX_HELP_DESK);
    }
  });

  it("never names a tool this connection doesn't serve, nor an argument its tool doesn't take", () => {
    const balance = { chain: "sui", address: "0xuser", token: "0x2::sui::SUI" };
    const noBalanceTool = decideError(
      new ActionError("SWAP_REJECTED", "No.", {
        recovery: { kind: "call", target: { tool: "balance", args: balance } },
      }),
      {
        tool: "sodax_swap_prepare",
        args: PREPARE_ARGS,
        inputs: tool => (tool === "sodax_get_balance" ? undefined : allInputs(tool)),
      },
    );
    expect(noBalanceTool).toMatchObject({ terminal: true, nextAction: { type: "done" } });
    const strayField = failing(
      new ActionError("INVALID_AMOUNT", "No.", { recovery: ask("slippage") }),
      "sodax_swap_price",
    );
    expect(strayField).toMatchObject({ terminal: true, nextAction: { type: "done" } });
  });

  it("never offers a choice that reads as a secret", () => {
    const secret = "abandon ".repeat(11).concat("about");
    const decision = failing(
      new ActionError("UNKNOWN_TOKEN", "No.", {
        recovery: pickOr("toToken", [{ label: secret, args: { toToken: "0x1" } }]),
      }),
      "sodax_swap_price",
    );
    expect(decision).toMatchObject({ terminal: true });
    expect(JSON.stringify(decision)).not.toContain("abandon");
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
      nextAction: { type: "call_tool", tool: "sodax_swap_submit_and_track", args: TRACK_ARGS, afterSec: 30 },
    });
  });

  it("says when a failure that may pass is retried, as the action does, and that this server says when to stop", () => {
    expect(find("sodax_swap_price UPSTREAM_UNAVAILABLE").nextStep).toBe(
      "No. Call sodax_swap_price again in about 30 seconds with the same arguments; this server says when to stop.",
    );
    expect(find("sodax_swap_submit_and_track UPSTREAM_UNAVAILABLE").nextStep).toBe(
      "No. Call sodax_swap_submit_and_track again in about 30 seconds with the same arguments; this server says when to stop. The user must not send the swap again.",
    );
    const full = new ActionError("RATE_LIMITED", "Full.", {
      explain: "sodax_swap_price still works meanwhile: it holds none.",
      details: { retryAfterSec: 40 },
    });
    expect(failing(full, "sodax_swap_prepare")).toMatchObject({
      nextStep:
        "Full. sodax_swap_price still works meanwhile: it holds none. Call sodax_swap_prepare again in about 40 seconds with the same arguments; this server says when to stop.",
      nextAction: { afterSec: 40 },
    });
  });

  it("ends a failure that may pass once this server has retried it long enough, before and after a send", () => {
    const down = new ActionError("UPSTREAM_UNAVAILABLE", "Down.");
    const prepare = (failingForMs: number) =>
      decideError(down, { tool: "sodax_swap_prepare", args: PREPARE_ARGS, failingForMs });
    expect(prepare(3 * 60_000 - 1)).toMatchObject({ terminal: false, nextAction: { type: "call_tool" } });
    expect(prepare(3 * 60_000)).toMatchObject({ terminal: true, nextAction: { type: "done" } });
    expect(prepare(3 * 60_000).nextStep).toContain("kept failing for 3 minutes");
    const track = (failingForMs: number) =>
      decideError(down, { tool: "sodax_swap_submit_and_track", args: TRACK_ARGS, failingForMs });
    expect(track(3 * 60_000)).toMatchObject({ terminal: false });
    const ended = track(30 * 60_000);
    expect(ended).toMatchObject({ terminal: true, outcome: "unknown", nextAction: { type: "done" } });
    expect(ended.nextStep).toContain("must not send it again");
  });

  it("ends a refusal with nothing to try with a sentence that doesn't ask to try again", () => {
    const decision = failing(new ActionError("SWAP_REJECTED", "No."), "sodax_swap_prepare", {});
    expect(decision).toMatchObject({ terminal: true, nextAction: { type: "done" } });
    expect(decision.nextStep).toContain("Calling again won't help");
  });

  it.each(ACTION_ERROR_CODES)("never writes back a value that reads as a secret, whatever %s refused", code => {
    const refused = "abandon ".repeat(11).concat("about");
    for (const tool of [...PRE_SEND, ...AFTER_SEND]) {
      const decision = decideError(
        new ActionError(code, "No.", { details: { field: "query" }, recovery: ask("query") }),
        {
          tool,
          args: { query: refused, deadlineMinutes: 5 },
        },
      );
      expect(JSON.stringify(decision)).not.toContain("abandon");
    }
  });

  it("ends a failure whose throw site said nothing of what to ask", () => {
    expect(failed("INVALID_AMOUNT", "sodax_swap_price", { field: "amount" })).toMatchObject({
      nextAction: { type: "done" },
      terminal: true,
    });
  });
});
