import { describe, expect, it } from "vitest";
import { BRIDGE_HELP } from "../constants.js";
import type { BalanceResult } from "../services/shared/balance.js";
import { ACTION_ERROR_CODES, ActionError } from "../services/shared/errors.js";
import {
  ARBITRUM,
  BASE,
  DESTINATIONS,
  NON_EVM_READY,
  PAIRS,
  PREVIEW,
  READY,
  failure,
  listed,
  prepared,
  previewed,
  reached,
} from "./__fixtures__/bridgeResults.js";
import {
  type ToolResult,
  contractBreaks,
  unboundedAnswers,
  unboundedTopCall,
} from "./__fixtures__/nextActionChecks.js";
import { pairsDecision, prepareDecision } from "./bridgeDecisions.js";
import type { ActionToolName, Decision } from "./nextAction.js";
import { balanceDecision, errorDecision } from "./swapDecisions.js";

const TRACK = "sodax_bridge_submit_and_track";
const TOOLS: ActionToolName[] = ["sodax_bridge_tokens", "sodax_bridge_preview", "sodax_bridge_prepare", TRACK];
const decided = (result: ToolResult) => result as unknown as Decision;
const LOOKUPS: [string, Decision][] = [
  ["tokens", decided(listed())],
  ["tokens empty", decided(listed({ ...PAIRS, pairs: [] }))],
  ["destinations", decided(reached())],
  ["destinations empty", decided(reached({ ...DESTINATIONS, destinations: [] }))],
  ["preview", decided(previewed())],
  ["preview non-EVM", decided(previewed({ ...PREVIEW, prepareNeeds: ["fromAddress", "toAddress"] }))],
  ["prepare", decided(prepared())],
  ["prepare non-EVM", decided(prepared(NON_EVM_READY))],
  ["prepare without approve", decided(prepared({ ...READY, steps: READY.steps.slice(-1), batch: undefined }))],
  [
    "prepare with fee",
    decided(
      prepared({ ...READY, partnerFee: { amount: "0.05", symbol: "USDC" }, to: { ...READY.to, amount: "4.95" } }),
    ),
  ],
];
const ERRORS: [string, Decision][] = TOOLS.flatMap(tool =>
  ACTION_ERROR_CODES.map(
    code =>
      [
        `${tool} ${code}`,
        decided(failure(code, tool, { amount: "5" }, { field: tool === TRACK ? "txHash" : "amount" })),
      ] as [string, Decision],
  ),
);
const SPECIAL_ERRORS: [string, ActionError][] = [
  [
    "pair",
    new ActionError("BRIDGE_REJECTED", "No.", {
      details: { reason: "not_bridgeable", field: "toToken" },
      hint: { options: [{ label: "USDC", args: { toToken: "0xtoken" } }] },
    }),
  ],
  ["chain", new ActionError("BRIDGE_REJECTED", "No.", { details: { reason: "same_chain", field: "toChain" } })],
  ["limit", new ActionError("BRIDGE_REJECTED", "No.", { details: { reason: "above_limit", field: "amount" } })],
  ["capacity", new ActionError("BRIDGE_REJECTED", "No.", { details: { reason: "no_capacity" } })],
  [
    "wallet",
    new ActionError("BRIDGE_REJECTED", "No.", {
      details: { reason: "wallet_cannot_build" },
      hint: { balance: { chain: "solana", address: "wallet", token: "native", for: "bridge" } },
    }),
  ],
  ["recipient", new ActionError("INVALID_ADDRESS", "No.", { details: { missing: ["fromAddress", "toAddress"] } })],
  ["amount", new ActionError("AMOUNT_TOO_LOW", "No.", { details: { suggestedAmount: "1", symbol: "USDC" } })],
  ["unreadable token", new ActionError("UNKNOWN_TOKEN", "No.", { details: { reason: "unreadable" } })],
  // A code that usually passes, which its throw site says won't: handed off in the tool's own words.
  ["won't pass", new ActionError("UPSTREAM_UNAVAILABLE", "No.", { retryable: false })],
];
// The token tools serve both: a lookup or a read for a bridge fails, and reads, in a bridge's words.
const FOR_BRIDGE = (["sodax_resolve_token", "sodax_get_balance"] as const).flatMap(tool =>
  [...SPECIAL_ERRORS, ["internal", new ActionError("INTERNAL", "No.")] as const].map(
    ([name, error]): [string, Decision] => [
      `${tool} for a bridge ${name}`,
      errorDecision(error, { tool, args: { for: "bridge" } }),
    ],
  ),
);
const NATIVE = { symbol: "ETH", address: "0x0", amount: "1", baseUnits: "1" };
const ALL: [string, Decision][] = [
  ...LOOKUPS,
  ...ERRORS,
  ...TOOLS.flatMap(tool =>
    SPECIAL_ERRORS.map(([name, error]): [string, Decision] => [
      `${tool} ${name}`,
      errorDecision(error, { tool, args: {} }),
    ]),
  ),
  ...FOR_BRIDGE,
  [
    "a native balance for a bridge",
    balanceDecision(
      {
        chain: { key: "0xa4b1.arbitrum", name: "Arbitrum" },
        native: NATIVE,
        token: NATIVE,
      } as unknown as BalanceResult,
      "bridge",
    ),
  ],
];

// The lookups that advance to another call: a pair to its preview, a chain to its pairs.
const FORWARD: Record<string, ActionToolName> = { tokens: "sodax_bridge_preview", destinations: "sodax_bridge_tokens" };

describe("every bridge decision", () => {
  it.each(ALL)("%s keeps the contract", (_, decision) => {
    expect(contractBreaks(decision)).toEqual([]);
  });

  it.each(ALL)("%s makes no unbounded call that can loop", (_, decision) => {
    const call = unboundedTopCall(decision);
    // A wallet build refusal reads a balance, whose result is terminal.
    if (call) expect(call.tool).toBe("sodax_get_balance");
  });

  it.each(ALL)("%s bounds every call an answer leads back to", (name: string, decision: Decision) => {
    const calls = unboundedAnswers(decision.nextAction);
    // These advance to a different tool; neither destination returns to its caller.
    const forward = FORWARD[name] ?? (name.startsWith("preview") ? "sodax_bridge_prepare" : undefined);
    expect(calls.every(call => call.tool === forward)).toBe(true);
  });

  // The decisions shared with the swap tools take their words from the tool: a bridge's never names a swap, but in the
  // help desk's line, which covers both.
  it.each(ALL)("%s never names a swap", (_, decision) => {
    expect(decision.nextStep.replace(BRIDGE_HELP, "")).not.toMatch(/\bswaps?\b/i);
  });
});

describe("bridge choices", () => {
  it("asks for a pair, then an amount, before previewing its canonical addresses", () => {
    expect(pairsDecision(PAIRS)).toMatchObject({
      terminal: false,
      nextAction: {
        type: "choose",
        options: [
          {
            args: {
              fromChain: ARBITRUM.key,
              toChain: BASE.key,
              fromToken: READY.from.address,
              toToken: READY.to.address,
            },
          },
        ],
        next: {
          type: "provide",
          fields: [{ name: "amount" }],
          next: { type: "call_tool", tool: "sodax_bridge_preview" },
        },
      },
    });
  });

  it("distinguishes pairs with the same symbols by their addresses", () => {
    const second = { ...PAIRS.pairs[0], from: { ...PAIRS.pairs[0].from, address: "0xother" } };
    const action = pairsDecision({ ...PAIRS, pairs: [...PAIRS.pairs, second] }).nextAction;
    if (action.type !== "choose") throw new Error("expected pair choices");
    expect(new Set(action.options.map(option => option.label)).size).toBe(2);
    expect(action.options[1].args.fromToken).toBe("0xother");
  });

  it("says a pair arrives as another token when its symbols differ", () => {
    const vault = { ...PAIRS.pairs[0], to: { symbol: "sodaUSDC", address: "0xvault" } };
    const action = pairsDecision({ ...PAIRS, pairs: [...PAIRS.pairs, vault] }).nextAction;
    if (action.type !== "choose") throw new Error("expected pair choices");
    expect(action.options.map(option => option.label)).toEqual([
      "USDC to USDC",
      "USDC to sodaUSDC (sodaUSDC is a different token from USDC)",
    ]);
  });

  it("names the approve only when there is one", () => {
    const decision = prepareDecision({ ...READY, steps: READY.steps.slice(-1), batch: undefined });
    expect(decision.nextStep).toContain("send the bridge step");
    expect(decision.nextStep).not.toMatch(/approve/);
  });
});
