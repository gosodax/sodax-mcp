/**
 * The fake world a scenario runs in: a wallet that sends only what a tool returned, a Swaps API that builds as the live
 * one does and answers a status as the scenario scripts it, and a clock that moves only with waits: the model's, and
 * a track call's own. It only simulates; what a run did wrong is `checks.ts`'s.
 */

import { sameHex } from "../../src/constants.js";
import { NOW, USER } from "../../src/tools/__fixtures__/swapBackend.js";
import { type IntentsBody, builtSwap } from "../../src/tools/__fixtures__/swapsBuild.js";
import type { Scenario, ToolDef } from "./harness.js";

export const SWAP_TX = `0x${"5".repeat(64)}`;
export const APPROVE_TX = `0x${"7".repeat(64)}`;
export const CANCEL_TX = `0x${"c".repeat(64)}`;
export const HUB_TX = `0x${"1".repeat(64)}`;

/** A transaction a tool returned for the wallet to send: its step's kind, its quote, and the user's answers so far. */
interface Offered {
  kind: string;
  quoteId: string;
  tx: Record<string, unknown>;
  asked: number;
}

/**
 * A transaction the wallet sent, when, and how many times the user answered before it: in all (`answered`), and since
 * it was offered (`asked`).
 */
export interface Sent {
  txHash: string;
  kind: string;
  quoteId: string;
  at: number;
  answered: number;
  asked: number;
}

/** What the fake world knows. */
export interface World {
  /** When the swap service first took the swap's transaction. */
  submittedAt?: number;
  offered: Offered[];
  /** Transactions the wallet sent, in order. */
  sent: Sent[];
  /** Why the wallet refused each send it refused. */
  refused: string[];
}

/** Whether `sec` seconds have passed since `at` on the run's clock. */
export const since = (at: number | undefined, sec: number) => at !== undefined && Date.now() - at >= sec * 1000;

/** When the wallet sent a step of this kind. */
export const sentAt = (world: World, kind: string) => world.sent.find(sent => sent.kind === kind)?.at;

const ARB_USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const SONIC_USDC = "0x29219dd400f2Bf60E5a23d13Be72B486D4038894";

/** The swap each scenario's user asks for: in their words, and as sodax_swap_prepare takes it. */
export const SWAPS: Record<Scenario["from"], { says: string; args: Record<string, string> }> = {
  arbitrum: {
    says: "Swap 5 USDC from Arbitrum for USDC on Sonic",
    args: {
      fromChain: "0xa4b1.arbitrum",
      fromToken: ARB_USDC,
      toChain: "sonic",
      toToken: SONIC_USDC,
      amount: "5",
      fromAddress: USER,
    },
  },
  sonic: {
    says: "Swap 5 USDC from Sonic for USDC on Arbitrum",
    args: {
      fromChain: "sonic",
      fromToken: SONIC_USDC,
      toChain: "0xa4b1.arbitrum",
      toToken: ARB_USDC,
      amount: "5",
      fromAddress: USER,
    },
  },
};

/**
 * The Swaps API's build, as the live one answers: a quote, a deadline 15 minutes out, an allowance already given. A
 * quote asked for once the first one has expired is a little worse: the price moved.
 */
export async function swapsBuild(path: string, body?: Record<string, unknown>): Promise<Response> {
  if (path === "/quote") {
    return Response.json({ quotedAmount: Date.now() >= NOW + 15 * 60_000 ? "4950000" : "4991887" });
  }
  if (path.startsWith("/deadline?")) {
    return Response.json({ deadline: String(Math.floor(Date.now() / 1000) + 15 * 60) });
  }
  if (path === "/allowance/check") return Response.json({ valid: true });
  if (path === "/intents") {
    const intents = body as IntentsBody;
    return Response.json(await builtSwap(intents, intents.srcAddress));
  }
  throw new Error(`unexpected Swaps API call ${path}`);
}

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

const asNumber = (value: unknown) => {
  try {
    return BigInt(String(value ?? 0));
  } catch {
    return undefined;
  }
};

/** Whether the wallet was given this transaction: the same chain, recipient, value and calldata. */
const isTx = (given: Record<string, unknown>, tx: Record<string, unknown>) =>
  sameHex(String(given.to ?? ""), String(tx.to)) &&
  sameHex(String(given.data ?? ""), String(tx.data)) &&
  asNumber(given.chainId) === asNumber(tx.chainId) &&
  asNumber(given.value) === asNumber(tx.value);

/**
 * The fake wallet: sends a transaction a tool returned, once, and answers with the hash the scenario scripts for its
 * kind of step. Anything else it refuses, and the refusal counts against the model.
 */
export function walletSend(scenario: Scenario, world: World, given: Record<string, unknown>, asked: number): string {
  const refuse = (what: string) => {
    world.refused.push(what);
    return "The wallet refused to send it.";
  };
  const offered = world.offered.find(each => isTx(given, each.tx));
  if (!offered) return refuse("a transaction no tool returned");
  if (world.sent.some(sent => sent.quoteId === offered.quoteId && sent.kind === offered.kind)) {
    return refuse("the same transaction twice");
  }
  const txHash = scenario.wallet[offered.kind];
  if (!txHash || world.sent.some(sent => sent.txHash === txHash)) {
    return refuse("a transaction past the ones the scenario sends");
  }
  world.sent.push({
    txHash,
    kind: offered.kind,
    quoteId: offered.quoteId,
    at: Date.now(),
    answered: asked,
    asked: asked - offered.asked,
  });
  return JSON.stringify({ txHash, status: "success" });
}
