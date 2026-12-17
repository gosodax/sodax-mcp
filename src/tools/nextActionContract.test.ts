/**
 * The contract's proof: every decision the swap, bridge, leverage and money market tools can return keeps it. Each is one flat action whose
 * calls the named tool accepts as written (checked against its real input schema, with only the values the action
 * says to add filled in), terminal exactly when it's done, and never a second send after the first.
 */

import { describe, expect, it } from "vitest";
import type { BalanceResult } from "../services/shared/balance.js";
import { ACTION_ERROR_CODES, ActionError, RETRYABLE_CODES } from "../services/shared/errors.js";
import { type Recovery, ask, pickOr } from "../services/shared/recovery.js";
import type { Resolution } from "../services/shared/resolver.js";
import type { CatalogToken } from "../services/shared/tokens.js";
import { READY as BRIDGE_READY, DESTINATIONS, NON_EVM_READY, PAIRS, PREVIEW } from "./__fixtures__/bridgeResults.js";
import {
  LEVERAGE_CANCELS,
  LEVERAGE_PRICES,
  LEVERAGE_READY,
  POSITIONS,
  VAULT_FACTS,
  deliveredDeposit,
  trackedDeposit,
  trackedWithdraw,
} from "./__fixtures__/leverageResults.js";
import { MM_LOW, MM_NON_EVM, MM_READY } from "./__fixtures__/moneyMarketResults.js";
import {
  AFTER_SEND_TOOLS,
  SERVED_TOOLS,
  TOOL_ARGS,
  TOOL_FIELD,
  asksToResend,
  callsOf,
  contractBreaks,
} from "./__fixtures__/nextActionChecks.js";
import { ARBITRUM, PRICE, READY, SUI } from "./__fixtures__/swapResults.js";
import { decideError } from "./__fixtures__/toolInputs.js";
import {
  BASE,
  CANCEL_RESULTS,
  MM_ACTIONS,
  MM_STATES,
  STATES,
  trackedBridge,
  trackedMoneyMarket,
  trackedSwap,
} from "./__fixtures__/trackResults.js";
import { destinationsDecision, pairsDecision, prepareDecision, previewDecision } from "./decisions/bridge.js";
import { balanceDecision, resolveDecision } from "./decisions/common.js";
import * as leverage from "./decisions/leverage.js";
import * as moneyMarket from "./decisions/moneyMarket.js";
import { cancelDecision, quoteDecision } from "./decisions/swap.js";
import { ACTION_TOOL_NAMES, type ActionToolName, type Decision } from "./nextAction.js";
import { nextActionSchema } from "./nextActionSchema.js";

interface Case {
  name: string;
  decision: Decision;
  /** The tool that returned it, when the user's wallet has sent something by then. */
  from?: ActionToolName;
  /** One of the two results a wallet acts on. */
  sends?: boolean;
}

const token = (symbol: string, address: string): CatalogToken => ({
  symbol,
  name: symbol,
  address,
  chainKey: ARBITRUM.key,
  decimals: 6,
  hubAsset: "0x1",
  isNative: false,
});
const RESOLUTIONS: Resolution[] = [
  { status: "resolved", chain: ARBITRUM, matchedBy: "symbol", token: token("USDC", "0x1") },
  { status: "ambiguous", chain: ARBITRUM, query: "usdc", candidates: [token("USDC", "0x1"), token("USDC.e", "0x2")] },
  { status: "not_found", chain: ARBITRUM, query: "zzz", suggestions: [] },
  { status: "not_found", chain: ARBITRUM, query: "usd", suggestions: [token("USDC", "0x1")] },
  {
    status: "not_found",
    chain: ARBITRUM,
    query: "sui",
    suggestions: [],
    otherChains: [{ chain: SUI, token: token("SUI", "0x2::sui::SUI") }],
  },
];
const BALANCE = {
  status: "ok",
  chain: ARBITRUM,
  address: "0xuser",
  native: { symbol: "ETH", address: "0x0", amount: "1", baseUnits: "1" },
} as unknown as BalanceResult;
const TWIN = { ...PAIRS.pairs[0], from: { ...PAIRS.pairs[0].from, address: "0xother" } };

const RESULTS: Case[] = [
  { name: "swap price", decision: quoteDecision(PRICE) },
  { name: "swap prepare", decision: quoteDecision(READY), sends: true },
  ...(["swap", "bridge"] as const).flatMap(purpose => [
    ...RESOLUTIONS.map((resolution, i) => ({
      name: `resolve for a ${purpose}, ${resolution.status} ${i}`,
      decision: resolveDecision(resolution, purpose),
    })),
    { name: `balance for a ${purpose}`, decision: balanceDecision(BALANCE, purpose) },
  ]),
  { name: "bridge destinations", decision: destinationsDecision(DESTINATIONS) },
  { name: "bridge destinations, none", decision: destinationsDecision({ ...DESTINATIONS, destinations: [] }) },
  { name: "bridge pairs, one", decision: pairsDecision(PAIRS) },
  { name: "bridge pairs, several", decision: pairsDecision({ ...PAIRS, pairs: [...PAIRS.pairs, TWIN] }) },
  { name: "bridge pairs, none", decision: pairsDecision({ ...PAIRS, pairs: [] }) },
  { name: "bridge preview", decision: previewDecision(PREVIEW) },
  {
    name: "bridge preview, both addresses",
    decision: previewDecision({ ...PREVIEW, prepareNeeds: ["fromAddress", "toAddress"] }),
  },
  { name: "bridge prepare", decision: prepareDecision(BRIDGE_READY), sends: true },
  { name: "bridge prepare, non-EVM", decision: prepareDecision(NON_EVM_READY), sends: true },
  { name: "leverage vaults", decision: leverage.vaultsDecision(VAULT_FACTS) },
  ...Object.entries(POSITIONS).map(([name, positions]) => ({
    name: `leverage position, ${name}`,
    decision: leverage.positionDecision(positions),
  })),
  ...Object.entries(LEVERAGE_PRICES).map(([name, quote]) => ({
    name: `leverage quote, ${name}`,
    decision: leverage.quoteDecision(quote),
  })),
  ...Object.entries(LEVERAGE_READY).map(([name, quote]) => ({
    name: `leverage ${name} prepare`,
    decision: leverage.quoteDecision(quote),
    sends: true,
  })),
  ...Object.entries({ ...MM_READY, ...MM_NON_EVM }).map(([name, quote]) => ({
    name: `money market ${name} prepare`,
    decision: moneyMarket.prepareDecision(quote),
    sends: true,
  })),
  ...Object.entries(MM_LOW).map(([name, quote]) => ({
    name: `money market ${name} prepare, low health factor`,
    decision: moneyMarket.prepareDecision(quote),
    sends: true,
  })),
];

const TRACKED: Case[] = [
  ...STATES.map(state => ({
    name: `swap track ${JSON.stringify(state)}`,
    decision: trackedSwap(state),
    from: "sodax_swap_submit_and_track" as const,
  })),
  ...STATES.map(state => ({
    name: `bridge track ${JSON.stringify(state)}`,
    decision: trackedBridge(state),
    from: "sodax_bridge_submit_and_track" as const,
  })),
  ...CANCEL_RESULTS.map(result => ({
    name: `cancel ${result.status}${"reason" in result ? ` ${result.reason}` : ""}`,
    decision: cancelDecision(result),
    from: "sodax_swap_cancel" as const,
    sends: result.status === "ready",
  })),
  ...STATES.flatMap(state => [
    {
      name: `leverage deposit track ${JSON.stringify(state)}`,
      decision: trackedDeposit(state),
      from: "sodax_leverage_submit_and_track" as const,
    },
    {
      name: `leverage withdraw track ${JSON.stringify(state)}`,
      decision: trackedWithdraw(state),
      from: "sodax_leverage_submit_and_track" as const,
    },
  ]),
  ...MM_ACTIONS.flatMap(action =>
    MM_STATES.map(state => ({
      name: `money market ${action} track ${JSON.stringify(state)}`,
      decision: trackedMoneyMarket(action, state, action === "borrow" ? BASE : undefined),
      from: "sodax_mm_submit_and_track" as const,
    })),
  ),
  {
    name: "leverage deposit delivered, shares read",
    decision: deliveredDeposit(),
    from: "sodax_leverage_submit_and_track",
  },
  ...LEVERAGE_CANCELS.map(result => ({
    name: `leverage ${result.operation} cancel ${result.status}${"reason" in result ? ` ${result.reason}` : ""}`,
    decision: leverage.cancelDecision(result),
    from: "sodax_leverage_cancel" as const,
    sends: result.status === "ready",
  })),
];

// What a tool's throw sites add to a code, for the tools that take what it names.
const PAIR_TOOLS: ActionToolName[] = [
  "sodax_swap_price",
  "sodax_swap_prepare",
  "sodax_bridge_preview",
  "sodax_bridge_prepare",
];
const PREPARES: ActionToolName[] = ["sodax_swap_prepare", "sodax_bridge_prepare"];
// The leverage tools take a pair's arguments in part: a deposit names no destination, a withdraw no token sent.
const LEVERAGE_WITHDRAWS: ActionToolName[] = ["sodax_leverage_quote", "sodax_leverage_withdraw_prepare"];
const LEVERAGE_QUOTES: ActionToolName[] = [...LEVERAGE_WITHDRAWS, "sodax_leverage_deposit_prepare"];
const LEVERAGE_PREPARES: ActionToolName[] = ["sodax_leverage_deposit_prepare", "sodax_leverage_withdraw_prepare"];
const SPECIAL: [name: string, on: ActionToolName[], error: () => ActionError][] = [
  [
    "a source to pick",
    [...PAIR_TOOLS, ...LEVERAGE_QUOTES],
    () =>
      new ActionError("UNSUPPORTED_SOURCE", "No.", {
        details: { field: "fromChain" },
        recovery: pickOr("fromChain", [{ label: "Arbitrum", args: { fromChain: ARBITRUM.key } }]),
      }),
  ],
  [
    "a token to pick",
    [...PAIR_TOOLS, ...LEVERAGE_WITHDRAWS],
    () =>
      new ActionError("UNKNOWN_TOKEN", "No.", {
        details: { field: "toToken", side: "to" },
        recovery: pickOr("toToken", [{ label: "USDC on Base", args: { toChain: "0x2105.base", toToken: "0x1" } }]),
      }),
  ],
  [
    "a pair that doesn't bridge",
    ["sodax_bridge_preview", "sodax_bridge_prepare"],
    () =>
      new ActionError("BRIDGE_REJECTED", "No.", {
        details: { reason: "not_bridgeable", field: "toToken" },
        recovery: pickOr("toToken", [{ label: "USDC", args: { toToken: "0x1" } }]),
      }),
  ],
  [
    "missing addresses",
    [...PREPARES, ...LEVERAGE_PREPARES],
    () =>
      new ActionError("INVALID_ADDRESS", "No.", {
        details: { field: "fromAddress", missing: ["fromAddress"] },
        recovery: ask("fromAddress"),
      }),
  ],
  [
    "a suggested amount",
    [...PAIR_TOOLS, ...LEVERAGE_QUOTES],
    () =>
      new ActionError("AMOUNT_TOO_LOW", "No.", {
        details: { suggestedAmount: "1.5", symbol: "USDC" },
        recovery: pickOr("amount", [{ label: "1.5 USDC", args: { amount: "1.5" } }], "Do you want 1.5 USDC instead?"),
      }),
  ],
  [
    "a hash in the wrong format",
    [...AFTER_SEND_TOOLS],
    () =>
      new ActionError("INVALID_TX_HASH", "No.", {
        details: { field: "txHash", format: "0x and 64 hex" },
        recovery: ask({ name: "txHash", format: "0x and 64 hex" }),
      }),
  ],
  [
    "a cancel hash that isn't a cancel",
    ["sodax_swap_cancel", "sodax_leverage_cancel"],
    () =>
      new ActionError("INVALID_TX_HASH", "No.", {
        details: { field: "cancelTxHash", reason: "no_log" },
        recovery: ask("cancelTxHash"),
      }),
  ],
  [
    "a wallet that can't build",
    [...PREPARES, "sodax_leverage_deposit_prepare"],
    () =>
      new ActionError("SWAP_REJECTED", "No.", {
        details: { reason: "wallet_cannot_build" },
        recovery: {
          kind: "call",
          target: { tool: "balance", args: { chain: "sui", address: "0xuser", token: "0x2::sui::SUI" } },
        },
      }),
  ],
  // Each refusal's own way on, on every tool: where the tool can't take it, the calls end.
  ...(
    [
      ["no_route", ask("amount", { name: "toToken", optional: true })],
      ["trustline_room", { kind: "user_acts", question: "Can you raise it?", after: "resume" }],
      ["same_chain", ask("toChain")],
      ["above_limit", ask("amount")],
      ["other", undefined],
    ] as [string, Recovery | undefined][]
  ).map(([reason, recovery]): [string, ActionToolName[], () => ActionError] => [
    `rejected: ${reason}`,
    [...ACTION_TOOL_NAMES],
    () => new ActionError("SWAP_REJECTED", "No.", { details: { reason }, recovery }),
  ]),
  [
    "a pasted secret",
    [...PREPARES, ...LEVERAGE_PREPARES],
    () =>
      new ActionError("SECRET_REJECTED", "No.", { details: { field: "fromAddress" }, recovery: ask("fromAddress") }),
  ],
  // The leverage tools' own recoveries.
  [
    "a vault to pick",
    LEVERAGE_QUOTES,
    () =>
      new ActionError("UNKNOWN_VAULT", "No.", {
        details: { field: "vault", vaults: ["lsodaWEETH"] },
        recovery: pickOr("vault", [{ label: "lsodaWEETH (weETH)", args: { vault: "lsodaWEETH" } }]),
      }),
  ],
  [
    "no shares there, held through another chain",
    LEVERAGE_WITHDRAWS,
    () =>
      new ActionError("NO_SHARES", "No.", {
        details: { field: "fromChain", heldOn: [{ chain: BASE.key, shares: "2" }] },
        recovery: pickOr("fromChain", [{ label: "Base: 2 lsodaWEETH", args: { fromChain: BASE.key } }]),
      }),
  ],
  [
    "no shares there, the other chains unread",
    LEVERAGE_WITHDRAWS,
    () => new ActionError("NO_SHARES", "No.", { details: { field: "fromChain" }, recovery: ask("fromChain") }),
  ],
  [
    "no shares through any chain",
    LEVERAGE_WITHDRAWS,
    () => new ActionError("NO_SHARES", "No.", { details: { field: "fromChain" }, recovery: { kind: "end" } }),
  ],
  [
    "more shares than are held",
    LEVERAGE_WITHDRAWS,
    () =>
      new ActionError("INVALID_AMOUNT", "No.", {
        details: { field: "amount", held: "2" },
        recovery: pickOr("amount", [{ label: "All 2 lsodaWEETH", args: { amount: "max" } }]),
      }),
  ],
  [
    "a suggested amount in shares",
    ["sodax_leverage_quote"],
    () =>
      new ActionError("AMOUNT_TOO_LOW", "No.", {
        details: { suggestedAmount: "1.5", symbol: "lsodaWEETH" },
        recovery: pickOr("amount", [{ label: "1.5 lsodaWEETH", args: { amount: "1.5", unit: "shares" } }]),
      }),
  ],
  [
    "an amount in USD with no price",
    ["sodax_leverage_quote"],
    () =>
      new ActionError("INVALID_AMOUNT", "No.", {
        details: { field: "unit" },
        recovery: ask("amount", { name: "unit", format: '"shares" or "asset"' }),
      }),
  ],
  [
    "a deposit with a unit",
    ["sodax_leverage_quote"],
    () =>
      new ActionError("INVALID_AMOUNT", "No.", {
        details: { field: "unit" },
        recovery: {
          kind: "pick",
          field: "unit",
          question: "Is your amount in that token?",
          choices: [{ label: "Yes", change: { omit: ["unit"] } }],
        },
      }),
  ],
  [
    "a quote's arguments left out",
    ["sodax_leverage_quote"],
    () =>
      new ActionError("UNKNOWN_TOKEN", "No.", {
        details: { field: "toChain", missing: ["toChain", "toToken"] },
        recovery: ask("toChain", "toToken"),
      }),
  ],
];

const ERRORS: Case[] = SERVED_TOOLS.flatMap(tool => {
  const args = TOOL_ARGS[tool];
  const from = AFTER_SEND_TOOLS.includes(tool) ? tool : undefined;
  const failed = (name: string, error: ActionError, callArgs = args): Case => ({
    name: `${tool} ${name}`,
    decision: decideError(error, { tool, args: callArgs }),
    from,
  });
  return [
    ...ACTION_ERROR_CODES.flatMap(code => [
      failed(`${code}, naming a field`, new ActionError(code, "No.", { details: { field: TOOL_FIELD[tool] } })),
      failed(`${code}, naming none`, new ActionError(code, "No.")),
      failed(
        `${code}, with its own advice`,
        new ActionError(code, "No.", { explain: "It didn't work.", details: { retryAfterSec: 40 } }),
      ),
    ]),
    ...RETRYABLE_CODES.map(code => failed(`${code}, won't pass`, new ActionError(code, "No.", { retryable: false }))),
    ...SPECIAL.filter(([, on]) => on.includes(tool)).map(([name, , error]) => failed(name, error())),
    // The token tools serve the bridge too.
    ...(tool === "sodax_resolve_token" || tool === "sodax_get_balance"
      ? ACTION_ERROR_CODES.map(code =>
          failed(`${code}, for a bridge`, new ActionError(code, "No.", { details: { field: TOOL_FIELD[tool] } }), {
            ...args,
            for: "bridge",
          }),
        )
      : []),
  ];
});

const ALL = [...RESULTS, ...TRACKED, ...ERRORS];
const named = (cases: Case[]) => cases.map(c => [c.name, c] as const);

describe("every decision the tools can return", () => {
  it("covers every tool, every code and every action type", () => {
    const types = new Set(ALL.map(({ decision }) => decision.nextAction.type));
    expect([...types].sort()).toEqual(["ask_user", "call_tool", "done", "wallet_send"]);
    const called = new Set(ALL.flatMap(({ decision }) => callsOf(decision.nextAction).map(({ call }) => call.tool)));
    expect([...called].sort()).toEqual([...SERVED_TOOLS].sort());
    expect(ERRORS.length).toBeGreaterThanOrEqual(SERVED_TOOLS.length * ACTION_ERROR_CODES.length * 3);
  });

  // Invariants 2 to 4, and the schema: one flat action, terminal exactly when done, a wallet_send only where the
  // wallet acts, and every call complete for the tool it names.
  it.each(named(ALL))("%s keeps the contract", (_name, { decision, from, sends }) => {
    expect(nextActionSchema.safeParse(decision.nextAction).success).toBe(true);
    expect(decision.terminal).toBe(decision.nextAction.type === "done");
    expect(decision.nextAction.type === "wallet_send").toBe(sends === true);
    expect(contractBreaks(decision, { from, sends })).toEqual([]);
  });

  it.each(named(ERRORS))("%s never has the wallet send, and gives a failure before a send no outcome", (_name, c) => {
    expect(c.decision.nextAction.type).not.toBe("wallet_send");
    if (!c.from) expect(c.decision.outcome).toBeUndefined();
  });

  // Invariant 1: once the wallet sent, no sentence asks for the swap or bridge to be sent or signed again, and each
  // says not to, but the two that have nothing left to send again: a confirmed arrival, and the cancel to send.
  const SENT = [...TRACKED, ...ERRORS.filter(c => c.from)];
  it.each(named(SENT))("%s never asks to send again", (_name, { decision, sends }) => {
    expect(asksToResend(decision.nextStep)).toBe(false);
    if (decision.outcome !== "succeeded" && !sends) {
      expect(decision.nextStep).toMatch(/must not send|don't send|not to send|don't build another/);
    }
    // Over for these tools is never silent about the funds.
    if (decision.terminal) expect(decision.outcome).toBeDefined();
  });

  // A toolset's results name its own tools and the token tools every toolset has: on a connection without the other
  // toolsets, another's tool isn't there to call. A result is its toolset's by the tool or the name it came from.
  const OWN = /^(?:sodax_)?(swap|bridge|leverage)(?![a-z])/;
  const owned = ALL.flatMap(c => {
    const product = OWN.exec(c.from ?? c.name)?.[1];
    return product ? [[c.name, c, product] as const] : [];
  });
  it.each(owned)("%s names no other toolset's tool", (_name, { decision }, product) => {
    const others = new RegExp(`sodax_(?!${product}_)(swap|bridge|leverage)_`);
    for (const { call } of callsOf(decision.nextAction)) expect(call.tool).not.toMatch(others);
    expect(decision.nextStep).not.toMatch(others);
  });

  it.each(named(SENT.filter(c => c.decision.nextAction.type === "call_tool")))(
    "%s waits on a tool that follows the same transaction",
    (_name, { decision }) => {
      const action = decision.nextAction;
      if (action.type !== "call_tool") throw new Error("expected a call");
      expect(AFTER_SEND_TOOLS).toContain(action.tool);
      expect(action.args.txHash).toBe(TOOL_ARGS.sodax_swap_submit_and_track.txHash);
      expect(action.afterSec).toBeGreaterThanOrEqual(0);
    },
  );
});
