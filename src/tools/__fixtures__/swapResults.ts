/** Swap tool results as the services return them, for decisions to be tested on. */

import { ActionError, type ActionErrorCode } from "../../services/shared/errors.js";
import type { SwapQuote } from "../../services/swap/quote.js";
import type { ActionToolName } from "../nextAction.js";
import type { ToolResult } from "./nextActionChecks.js";
import { decideError } from "./toolInputs.js";

export const ARBITRUM = { key: "0xa4b1.arbitrum", name: "Arbitrum" };
export const SONIC = { key: "sonic", name: "Sonic" };
export const SUI = { key: "sui", name: "Sui" };
export const TX = `0x${"a".repeat(64)}`;
export const QUOTE_ID = "6f1c2d3e-4b5a-4c6d-8e7f-901234567890";
export const LATER = "2026-10-26T12:20:00.000Z";

const SUMMARY = {
  from: { chain: ARBITRUM, symbol: "USDC", address: "0xusdc", amount: "5" },
  to: { chain: SONIC, symbol: "S", address: "0xs", expectedAmount: "10" },
  usdValue: "5.00",
  usdOut: "5.00",
  quotedAt: LATER,
};

export const PRICE = { ...SUMMARY, status: "price", prepareNeeds: ["fromAddress"] } satisfies SwapQuote;

const tx = (to: string) => ({ from: "0xUser", to, value: "0x0", data: "0x", chainId: "0xa4b1" });

export const READY = {
  ...SUMMARY,
  status: "ready",
  to: { ...SUMMARY.to, minimumAmount: "9.9" },
  slippageBps: 100,
  quoteId: QUOTE_ID,
  intentHash: "0xintent",
  expiresAt: LATER,
  expiresInSec: 1200,
  fromAddress: "0xUser",
  toAddress: "0xuser",
  checks: { balance: "not_checked", recipient: "ok" },
  steps: [
    {
      kind: "approve",
      chainId: 42161,
      tx: tx("0xusdc"),
      approves: { token: "0xusdc", spender: "0xspender", amount: "5", symbol: "USDC" },
    },
    { kind: "swap", chainId: 42161, tx: tx("0xspender") },
  ],
  batch: {
    replaces: ["approve", "swap"],
    method: "wallet_sendCalls",
    params: [{ version: "2.0.0", chainId: "0xa4b1", from: "0xUser", atomicRequired: true }],
  },
} satisfies SwapQuote;

export const failure = (
  code: ActionErrorCode,
  tool: ActionToolName,
  args: Record<string, unknown>,
  details?: Record<string, unknown>,
  retryable?: boolean,
): ToolResult => {
  const error = new ActionError(code, "No.", { details, retryable });
  return { status: "error", error: { ...details, code }, ...decideError(error, { tool, args }) };
};
