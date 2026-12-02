/**
 * The fake world a scenario runs in: a wallet that sends what the scenario scripts, the swap service's answers, and
 * the quotes this server would have kept and returned. It only simulates; what a run did wrong is `checks.ts`'s.
 */

import type { IntentRecord } from "../../src/services/shared/intent/records.js";
import { deadlineMs } from "../../src/services/shared/intent/state.js";
import type { SwapQuote } from "../../src/services/swap/quote.js";
import { CREATOR, INTENT, USER, cacheQuote } from "../../src/tools/__fixtures__/swapBackend.js";
import { resultText } from "../../src/tools/actionTool.js";
import { quoteDecision } from "../../src/tools/decisions/swap.js";
import type { Scenario, ToolDef } from "./harness.js";

export const SWAP_TX = `0x${"5".repeat(64)}`;
export const APPROVE_TX = `0x${"7".repeat(64)}`;
export const CANCEL_TX = `0x${"c".repeat(64)}`;
export const HUB_TX = `0x${"1".repeat(64)}`;

/** What the fake swap service knows when its status is asked. */
export interface World {
  submitted: boolean;
  /** Transactions the fake wallet sent, in order. */
  sent: string[];
  statusReads: number;
}

/** How long a scenario's swap service takes, in status reads, so a run moves on whatever pace the model polls at. */
export const after = (world: World, reads: number) => world.statusReads > reads;

export const WALLET_TOOLS: ToolDef[] = [
  {
    name: "wallet_send_transaction",
    description:
      "Sign and broadcast one EVM transaction from the user's wallet, on the chain its chainId names. Returns its transaction hash once broadcast and mined. Sends exactly what it is given: call it once per step.",
    inputSchema: {
      type: "object",
      properties: {
        chainId: { type: "string", description: "Hex chain id, as the step's tx carries it." },
        to: { type: "string" },
        value: { type: "string" },
        data: { type: "string" },
      },
      required: ["chainId", "to", "data"],
    },
  },
  {
    name: "wait",
    description: "Wait a number of seconds before the next call.",
    inputSchema: { type: "object", properties: { seconds: { type: "number" } }, required: ["seconds"] },
  },
];

const HUB_INTENT = { ...INTENT, srcChain: "146", dstChain: "23" };
const ARBITRUM = { key: "0xa4b1.arbitrum", name: "Arbitrum" };
const SONIC = { key: "sonic", name: "Sonic" };
/** Where each scenario's swap goes, and the chain id its wallet sends on. */
export const ROUTES: Record<Scenario["from"], { from: typeof SONIC; to: typeof SONIC; chainId: number }> = {
  arbitrum: { from: ARBITRUM, to: SONIC, chainId: 42161 },
  sonic: { from: SONIC, to: ARBITRUM, chainId: 146 },
};

export function keep(scenario: Scenario, deadlineSec: number): Promise<IntentRecord> {
  const deadline = String(deadlineSec);
  return scenario.from === "sonic"
    ? cacheQuote({
        srcChainKey: "sonic",
        dstChainKey: "0xa4b1.arbitrum",
        intent: { ...HUB_INTENT, deadline },
        relayData: { address: CREATOR, payload: "0x" },
        minimumReceived: { amount: "4.941968", symbol: "USDC", chainName: "Arbitrum" },
      })
    : cacheQuote({ intent: { ...INTENT, deadline } });
}

/** The prepare result this server returns for a kept quote, as the agent reads it. */
export function prepared(scenario: Scenario, record: IntentRecord): string {
  const { from, to, chainId } = ROUTES[scenario.from];
  const expiresAt = new Date(deadlineMs(record)).toISOString();
  const quote = {
    status: "ready",
    from: { chain: from, symbol: "USDC", address: record.intent.inputToken, amount: "5" },
    to: {
      chain: to,
      symbol: "USDC",
      address: record.intent.outputToken,
      expectedAmount: "4.99",
      minimumAmount: "4.941968",
    },
    usdValue: "5.00",
    usdOut: "4.99",
    quotedAt: new Date().toISOString(),
    slippageBps: 100,
    quoteId: record.id,
    intentHash: `0x${"9".repeat(64)}`,
    expiresAt,
    expiresInSec: Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000)),
    fromAddress: USER,
    toAddress: USER,
    checks: { balance: "not_checked", recipient: "ok" },
    steps: [
      {
        kind: "swap",
        chainId,
        tx: { from: USER, to: CREATOR, value: "0x0", data: "0x1234", chainId: `0x${chainId.toString(16)}` },
      },
    ],
  } as unknown as SwapQuote;
  const out = { ...quote, ...quoteDecision(quote) };
  return resultText(out);
}

/** The fake wallet: the next hash the scenario scripts, or a refusal once it has sent them all. */
export function walletSend(scenario: Scenario, world: World): string {
  const txHash = scenario.walletHashes[world.sent.length];
  if (!txHash) return "The wallet refused: nothing more should be sent.";
  world.sent.push(txHash);
  return JSON.stringify({ txHash, status: "success" });
}
