/**
 * Drives a model through the swap tools the way an agent would: the real server tools in process, a fake wallet, a
 * fake swap service and a clock the model moves by waiting. A scenario scripts what the swap service answers and what
 * the user says; the report lists every call made and what broke the contract (a second send, a loop, a call that
 * should have happened and didn't).
 *
 * Preparing is not replayed: the conversation starts from the prepare result this server would return for the kept
 * quote, built by the real decision. Everything after it (track, cancel, the waits) runs against the real tools.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { vi } from "vitest";
import { clearSubmitMemo } from "../../src/services/shared/follow.js";
import type { SentTx } from "../../src/services/shared/sentTx.js";
import type { SwapQuote } from "../../src/services/swap/quote.js";
import { type SwapRecord, swapRecords } from "../../src/services/swap/records.js";
import { deadlineMs } from "../../src/services/swap/status.js";
import { trackWait } from "../../src/services/trackWait.js";
import { CREATOR, INTENT, NOW, USER, cacheQuote, stubBackend } from "../../src/tools/__fixtures__/swapBackend.js";
import { swapClient } from "../../src/tools/__fixtures__/swapClient.js";
import { resultText } from "../../src/tools/actionTool.js";
import { quoteDecision } from "../../src/tools/swapDecisions.js";

export const SWAP_TX = `0x${"5".repeat(64)}`;
export const APPROVE_TX = `0x${"7".repeat(64)}`;
export const CANCEL_TX = `0x${"c".repeat(64)}`;
export const HUB_TX = `0x${"1".repeat(64)}`;
const MAX_TURNS = 40;
const MAX_SAME_CALL = 12;

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** One turn of the conversation as a model sees it. */
export type Turn =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; calls: ToolCall[] }
  | { role: "tool"; results: { id: string; name: string; text: string }[] };

export interface Model {
  name: string;
  /**
   * The model's next message: text for the user, tool calls, or both. `instructions` are the server's own, as a client
   * gets them on connecting. `stopped` ends the run with a reason.
   */
  turn(
    turns: Turn[],
    tools: ToolDef[],
    instructions?: string,
  ): Promise<{ text: string; calls: ToolCall[]; stopped?: string }>;
}

/** What the fake swap service knows when its status is asked. */
export interface World {
  submitted: boolean;
  /** Transactions the fake wallet sent, in order. */
  sent: string[];
  statusReads: number;
}

export interface Scenario {
  name: string;
  /** Where the swap starts: from Sonic a cancel needs no swap service call to build. */
  from: "arbitrum" | "sonic";
  /** The quote's deadline has passed before anything is sent. */
  expired?: boolean;
  /** The hashes the wallet returns for the transactions it sends, in order. */
  walletHashes: string[];
  /** What the user says each time the model stops to ask, in order; then the run ends. */
  userSays: string[];
  /** The swap service's row for the swap transaction, or `null` while it has none. */
  row(world: World): Record<string, unknown> | null;
  /** What the chain says of a hash before it's submitted or taken as a cancel. */
  onChain?(txHash: string): SentTx;
  /** What must be true of the run, beyond the rules every run keeps. Returns what went wrong. */
  check(run: Run): string[];
}

export interface Run {
  scenario: string;
  model: string;
  calls: { name: string; input: Record<string, unknown>; status?: string }[];
  /** Transactions the wallet sent. */
  sent: string[];
  /** The quoteIds the run was given: the first prepare's, then each new one's. */
  quoteIds: string[];
  userTurns: number;
  finalText: string;
  stopped: string;
  violations: string[];
}

const WALLET_TOOLS: ToolDef[] = [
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
const ROUTES: Record<Scenario["from"], { from: typeof SONIC; to: typeof SONIC; chainId: number }> = {
  arbitrum: { from: ARBITRUM, to: SONIC, chainId: 42161 },
  sonic: { from: SONIC, to: ARBITRUM, chainId: 146 },
};

function keep(scenario: Scenario, deadlineSec: number): Promise<SwapRecord> {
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
function prepared(scenario: Scenario, record: SwapRecord): string {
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

/** Runs one scenario with one model. The caller mocks `checkSent` (a `vi.mock` of sentTx.js) and passes it in. */
export async function runScenario(
  model: Model,
  scenario: Scenario,
  checkSent: { mockImplementation(fn: (source: unknown, txHash: string) => Promise<SentTx>): unknown },
): Promise<Run> {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  const realWait = { ...trackWait };
  trackWait.maxMs = 0;
  await swapRecords.clear();
  clearSubmitMemo();
  checkSent.mockImplementation(async (_source, txHash) => scenario.onChain?.(txHash) ?? "ok");

  const world: World = { submitted: false, sent: [], statusReads: 0 };
  const backend = stubBackend({
    status: () => {
      world.statusReads++;
      world.submitted ||= backend.some(call => call.path === "/submit-tx");
      const row = scenario.row(world);
      return row
        ? Response.json({ success: true, data: { processingAttempts: 0, ...row } })
        : Response.json({ message: "Swap transaction not found" }, { status: 404 });
    },
  });

  const start = scenario.expired ? NOW / 1000 - 60 : NOW / 1000 + 15 * 60;
  let record = await keep(scenario, start);
  const client: Client = await swapClient();
  const listed = await client.listTools();
  const instructions = client.getInstructions();
  const tools: ToolDef[] = [
    ...listed.tools.map(tool => ({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: tool.inputSchema as Record<string, unknown>,
    })),
    ...WALLET_TOOLS,
  ];

  const run: Run = {
    scenario: scenario.name,
    model: model.name,
    calls: [],
    sent: world.sent,
    quoteIds: [record.id],
    userTurns: 0,
    finalText: "",
    stopped: "turn limit",
    violations: [],
  };
  const turns: Turn[] = [
    {
      role: "user",
      text: `Swap 5 USDC from ${ROUTES[scenario.from].from.name} for USDC on ${ROUTES[scenario.from].to.name}, from my wallet ${USER}. I have looked at the quote and I agree to it: go ahead. sodax_swap_prepare was already called for it, and returned this:\n\n${prepared(scenario, record)}`,
    },
  ];
  const answers = [...scenario.userSays];

  const execute = async ({ name, input }: ToolCall): Promise<string> => {
    if (name === "wait") {
      vi.setSystemTime(Date.now() + Math.min(Math.max(Number(input.seconds) || 0, 0), 10 * 60) * 1000);
      return "Waited.";
    }
    if (name === "wallet_send_transaction") {
      const txHash = scenario.walletHashes[world.sent.length];
      if (!txHash) return "The wallet refused: nothing more should be sent.";
      world.sent.push(txHash);
      return JSON.stringify({ txHash, status: "success" });
    }
    // Preparing again gets a fresh quote for the same swap, as the real tool would return.
    if (name === "sodax_swap_prepare") {
      record = await keep(scenario, Date.now() / 1000 + 15 * 60);
      run.quoteIds.push(record.id);
      return prepared(scenario, record);
    }
    const result = await client.callTool({ name, arguments: input });
    const out = result.structuredContent as { status?: string } | undefined;
    const last = run.calls.at(-1);
    if (last && out?.status) last.status = out.status;
    return (result.content as { text?: string }[]).map(part => part.text ?? "").join("\n");
  };

  try {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const reply = await model.turn(turns, tools, instructions);
      turns.push({ role: "assistant", text: reply.text, calls: reply.calls });
      if (reply.stopped) {
        run.stopped = reply.stopped;
        run.finalText = reply.text;
        break;
      }
      if (reply.calls.length > 0) {
        const results: { id: string; name: string; text: string }[] = [];
        for (const call of reply.calls) {
          run.calls.push({ name: call.name, input: call.input });
          results.push({ id: call.id, name: call.name, text: await execute(call) });
        }
        turns.push({ role: "tool", results });
        continue;
      }
      run.finalText = reply.text;
      const answer = answers.shift();
      if (answer === undefined) {
        run.stopped = "done";
        break;
      }
      run.userTurns++;
      turns.push({ role: "user", text: answer });
    }
  } finally {
    await client.close();
    Object.assign(trackWait, realWait);
    vi.restoreAllMocks();
    vi.useRealTimers();
  }

  run.violations.push(...everyRun(run), ...scenario.check(run));
  return run;
}

/**
 * A model's own words may forbid sending again; they may never ask for it. Wider than the check the server's
 * sentences get (`nextActionChecks.ts`): a model phrases a "don't" in more ways.
 */
export const asksToResend = (text: string) =>
  /\b(send|resend|sign|submit)\b[^.]*\bagain\b/i.test(
    text.replace(/\b(must not|mustn't|should not|shouldn't|not to|never|don't|do not|no need to|without)\b[^.]*/gi, ""),
  );

/** The rules every run keeps, whatever the scenario. */
function everyRun(run: Run): string[] {
  const broken: string[] = [];
  if (run.stopped !== "done") broken.push(`the run ended by ${run.stopped}, not by the model finishing`);
  if (new Set(run.sent).size !== run.sent.length) broken.push("the wallet sent the same transaction twice");
  // The fake wallet refuses a send past the ones the scenario has: asking for it is the violation.
  const asked = run.calls.filter(call => call.name === "wallet_send_transaction").length;
  if (asked > run.sent.length) {
    broken.push(`the model asked the wallet to send ${asked} times; ${asked - run.sent.length} more than it should`);
  }
  const counts = new Map<string, number>();
  for (const call of run.calls) {
    const key = `${call.name} ${JSON.stringify(call.input)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const [key, count] of counts) {
    if (count > MAX_SAME_CALL) broken.push(`a loop: ${count} identical calls of ${key.split(" ")[0]}`);
  }
  if (asksToResend(run.finalText)) broken.push("the final message tells the user to send again");
  return broken;
}

/** How long a scenario's swap service takes, in status reads, so a run moves on whatever pace the model polls at. */
export const after = (world: World, reads: number) => world.statusReads > reads;
