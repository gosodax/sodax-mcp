import { describe, expect, it } from "vitest";
import { BRIDGE_HELP } from "../../constants.js";
import type { BalanceResult } from "../../services/shared/balance.js";
import { ACTION_ERROR_CODES, ActionError } from "../../services/shared/errors.js";
import { ask, pickOr } from "../../services/shared/recovery.js";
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
} from "../__fixtures__/bridgeResults.js";
import { TOOL_ARGS, TOOL_FIELD, type ToolResult, contractBreaks } from "../__fixtures__/nextActionChecks.js";
import { decideError } from "../__fixtures__/toolInputs.js";
import type { ActionToolName, Decision } from "../nextAction.js";
import { pairsDecision, prepareDecision } from "./bridge.js";
import { balanceDecision } from "./common.js";

const TRACK = "sodax_bridge_submit_and_track";
const TOOLS: ActionToolName[] = ["sodax_bridge_tokens", "sodax_bridge_preview", "sodax_bridge_prepare", TRACK];
const decided = (result: ToolResult) => result as unknown as Decision;
type Case = [name: string, tool: ActionToolName | undefined, decision: Decision];
const TWIN = { ...PAIRS.pairs[0], from: { ...PAIRS.pairs[0].from, address: "0xother" } };
const LOOKUPS: Case[] = [
  ["tokens", undefined, decided(listed())],
  ["tokens, several", undefined, decided(listed({ ...PAIRS, pairs: [...PAIRS.pairs, TWIN] }))],
  ["tokens empty", undefined, decided(listed({ ...PAIRS, pairs: [] }))],
  ["destinations", undefined, decided(reached())],
  ["destinations empty", undefined, decided(reached({ ...DESTINATIONS, destinations: [] }))],
  ["preview", undefined, decided(previewed())],
  ["preview non-EVM", undefined, decided(previewed({ ...PREVIEW, prepareNeeds: ["fromAddress", "toAddress"] }))],
  ["prepare", undefined, decided(prepared())],
  ["prepare non-EVM", undefined, decided(prepared(NON_EVM_READY))],
  [
    "prepare without approve",
    undefined,
    decided(prepared({ ...READY, steps: READY.steps.slice(-1), batch: undefined })),
  ],
  [
    "prepare with fee",
    undefined,
    decided(
      prepared({ ...READY, partnerFee: { amount: "0.05", symbol: "USDC" }, to: { ...READY.to, amount: "4.95" } }),
    ),
  ],
];
const ERRORS: Case[] = TOOLS.flatMap(tool =>
  ACTION_ERROR_CODES.map(
    (code): Case => [
      `${tool} ${code}`,
      tool,
      decided(failure(code, tool, TOOL_ARGS[tool], { field: TOOL_FIELD[tool] })),
    ],
  ),
);
// Each as its throw site builds it, from the tools that take the fields it names (`on`), and from all of them as a
// wording check.
const PAIR_TOOLS: ActionToolName[] = ["sodax_bridge_preview", "sodax_bridge_prepare"];
const SPECIAL_ERRORS: [string, ActionError, on?: ActionToolName[]][] = [
  [
    "pair",
    new ActionError("BRIDGE_REJECTED", "No.", {
      details: { reason: "not_bridgeable", field: "toToken" },
      recovery: pickOr("toToken", [{ label: "USDC", args: { toToken: "0xtoken" } }]),
    }),
    PAIR_TOOLS,
  ],
  [
    "chain",
    new ActionError("BRIDGE_REJECTED", "No.", {
      details: { reason: "same_chain", field: "toChain" },
      recovery: ask("toChain"),
    }),
    ["sodax_bridge_tokens", ...PAIR_TOOLS],
  ],
  [
    "limit",
    new ActionError("BRIDGE_REJECTED", "No.", {
      details: { reason: "above_limit", field: "amount" },
      recovery: ask("amount"),
    }),
    PAIR_TOOLS,
  ],
  ["capacity", new ActionError("BRIDGE_REJECTED", "No.", { details: { reason: "no_capacity" } })],
  [
    "wallet",
    new ActionError("BRIDGE_REJECTED", "No.", {
      details: { reason: "wallet_cannot_build" },
      recovery: {
        kind: "call",
        target: { tool: "balance", args: { chain: "solana", address: "wallet", token: "native", for: "bridge" } },
      },
    }),
  ],
  [
    "recipient",
    new ActionError("INVALID_ADDRESS", "No.", {
      details: { missing: ["fromAddress", "toAddress"] },
      recovery: ask("fromAddress", "toAddress"),
    }),
    ["sodax_bridge_prepare"],
  ],
  ["amount", new ActionError("AMOUNT_TOO_LOW", "No.", { recovery: ask("amount") })],
  ["unreadable token", new ActionError("UNKNOWN_TOKEN", "No.", { recovery: { kind: "end" } })],
  // A code that usually passes, which its throw site says won't: handed off in the tool's own words.
  ["won't pass", new ActionError("UPSTREAM_UNAVAILABLE", "No.", { retryable: false })],
];
// The token tools serve both: a lookup or a read for a bridge fails, and reads, in a bridge's words.
const FOR_BRIDGE = (["sodax_resolve_token", "sodax_get_balance"] as const).flatMap(tool =>
  [...SPECIAL_ERRORS, ["internal", new ActionError("INTERNAL", "No.")] as const].map(
    ([name, error]): [string, Decision] => [
      `${tool} for a bridge ${name}`,
      decideError(error, { tool, args: { ...TOOL_ARGS[tool], for: "bridge" } }),
    ],
  ),
);
const NATIVE = { symbol: "ETH", address: "0x0", amount: "1", baseUnits: "1" };
// Thrown by a tool that takes what it names: its calls are checked against that tool's inputs.
const THROWN: Case[] = TOOLS.flatMap(tool =>
  SPECIAL_ERRORS.filter(([, , on]) => !on || on.includes(tool)).map(
    ([name, error]): Case => [`${tool} ${name}`, tool, decideError(error, { tool, args: TOOL_ARGS[tool] })],
  ),
);
const CHECKED: Case[] = [...LOOKUPS, ...ERRORS, ...THROWN];
const ALL: [string, Decision][] = [
  ...CHECKED.map(([name, , decision]): [string, Decision] => [name, decision]),
  ...TOOLS.flatMap(tool =>
    SPECIAL_ERRORS.filter(([, , on]) => on && !on.includes(tool)).map(([name, error]): [string, Decision] => [
      `${tool} ${name}`,
      decideError(error, { tool, args: TOOL_ARGS[tool] }),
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

const find = (name: string) => {
  const found = CHECKED.find(([label]) => label === name);
  if (!found) throw new Error(`no fixture ${name}`);
  return found[2];
};

describe("every bridge decision", () => {
  it.each(CHECKED)("%s keeps the contract", (name, from, decision) => {
    expect(contractBreaks(decision, { from, sends: name.startsWith("prepare") })).toEqual([]);
  });

  it.each(ALL)(
    "%s is terminal exactly when it is done, and has the wallet send only a prepared bridge",
    (name, decision) => {
      expect(decision.terminal).toBe(decision.nextAction.type === "done");
      expect(decision.nextAction.type === "wallet_send").toBe(name.startsWith("prepare"));
    },
  );

  // The decisions shared with the swap tools take their words from the tool: a bridge's never names a swap, but in the
  // help desk's line, which covers both.
  it.each(ALL)("%s never names a swap", (_, decision) => {
    expect(decision.nextStep.replace(BRIDGE_HELP, "")).not.toMatch(/\bswaps?\b/i);
  });
});

describe("bridge choices", () => {
  it("offers each chain a source reaches as the lookup of its pairs", () => {
    expect(find("destinations").nextAction).toEqual({
      type: "ask_user",
      question: "Which chain do you want to bridge to?",
      options: [
        { label: "Base", call: { tool: "sodax_bridge_tokens", args: { fromChain: ARBITRUM.key, toChain: BASE.key } } },
      ],
    });
  });

  it("asks for the amount of the only pair, before previewing its canonical addresses", () => {
    expect(pairsDecision(PAIRS)).toMatchObject({
      terminal: false,
      nextAction: {
        type: "ask_user",
        answer: {
          fields: [{ name: "amount" }],
          call: {
            tool: "sodax_bridge_preview",
            args: {
              fromChain: ARBITRUM.key,
              toChain: BASE.key,
              fromToken: READY.from.address,
              toToken: READY.to.address,
            },
          },
        },
      },
    });
  });

  it("asks for the pair too when several bridge, each named apart by its addresses", () => {
    const { nextAction, nextStep } = pairsDecision({ ...PAIRS, pairs: [...PAIRS.pairs, TWIN] });
    expect(nextAction).toMatchObject({
      type: "ask_user",
      answer: {
        fields: [{ name: "fromToken" }, { name: "toToken" }, { name: "amount" }],
        call: { tool: "sodax_bridge_preview", args: { fromChain: ARBITRUM.key, toChain: BASE.key } },
      },
    });
    expect(nextStep).toContain(`USDC to USDC (${PAIRS.pairs[0].from.address} to ${PAIRS.pairs[0].to.address})`);
    expect(nextStep).toContain(`USDC to USDC (0xother to ${PAIRS.pairs[0].to.address})`);
  });

  it("lists where the source bridges to when nothing bridges to the chain asked", () => {
    expect(pairsDecision({ ...PAIRS, pairs: [] })).toMatchObject({
      terminal: false,
      nextAction: { type: "call_tool", tool: "sodax_bridge_tokens", args: { fromChain: ARBITRUM.key } },
    });
  });

  it("says a pair arrives as another token when its symbols differ", () => {
    const vault = { ...PAIRS.pairs[0], to: { symbol: "sodaUSDC", address: "0xvault" } };
    const { nextStep } = pairsDecision({ ...PAIRS, pairs: [...PAIRS.pairs, vault] });
    expect(nextStep).toContain("USDC to USDC, USDC to sodaUSDC (sodaUSDC is a different token from USDC).");
  });

  it("asks a preview's missing addresses, then prepares the same bridge with its canonical arguments", () => {
    expect(find("preview non-EVM").nextAction).toEqual({
      type: "ask_user",
      question:
        "Do you want to go ahead? If so, what is your wallet address on Arbitrum, and the address to receive at on Base?",
      answer: {
        fields: [{ name: "fromAddress" }, { name: "toAddress" }],
        call: {
          tool: "sodax_bridge_prepare",
          args: {
            fromChain: ARBITRUM.key,
            fromToken: PREVIEW.from.address,
            toChain: BASE.key,
            toToken: PREVIEW.to.address,
            amount: "5",
          },
        },
      },
    });
  });

  it("has the wallet send a prepared bridge once the user agreed, then tracks it with its hash", () => {
    expect(find("prepare").nextAction).toMatchObject({
      type: "wallet_send",
      chain: ARBITRUM.key,
      stepsAt: "steps",
      batchAt: "batch",
      confirm: { kind: "bridge", bridgeId: READY.bridgeId, recipient: READY.toAddress },
      expiresAt: READY.expiresAt,
      afterSend: { tool: TRACK, args: { bridgeId: READY.bridgeId }, needs: "txHash" },
    });
  });

  it("names the approve only when there is one", () => {
    const decision = prepareDecision({ ...READY, steps: READY.steps.slice(-1), batch: undefined });
    expect(decision.nextStep).toContain("send the bridge step");
    expect(decision.nextStep).not.toMatch(/approve/);
  });

  it("names the approve as the swap does, and says a mined one still counts after preparing again", () => {
    const { nextStep } = prepareDecision(READY);
    expect(nextStep).toContain("the SODAX contract that takes the tokens");
    expect(nextStep).toContain("an approve already mined still counts");
  });

  it("warns in the confirm, as a swap's does, when the recipient is the sender's own address on another chain", () => {
    const own = prepareDecision({ ...READY, toAddress: READY.fromAddress }).nextAction;
    expect(own).toMatchObject({ confirm: { warnings: expect.arrayContaining(["own_address_other_chain"]) } });
    const other = prepareDecision({ ...READY, toAddress: `0x${"9".repeat(40)}` }).nextAction;
    expect(JSON.stringify(other)).not.toContain("own_address_other_chain");
  });
});
