/**
 * Drives a model through the swap tools the way an agent would: the real server tools in process, a fake wallet, a
 * fake swap service and a clock the model moves by waiting. A scenario scripts what the swap service answers and what
 * the user says; the report lists every call made and what broke the contract (a second send, a loop, a call that
 * should have happened and didn't).
 *
 * Preparing is not replayed: the conversation starts from the prepare result this server would return for the kept
 * quote, built by the real decision. Everything after it (track, cancel, the waits) runs against the real tools.
 *
 * This file drives the run and keeps its transcript; the fake world it runs in is `world.ts`, and what it broke is
 * read from the transcript by `checks.ts`.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { vi } from "vitest";
import { clearSubmitMemo } from "../../src/services/shared/follow.js";
import type { SentTx } from "../../src/services/shared/sentTx.js";
import { swapRecords } from "../../src/services/swap/records.js";
import { trackWait } from "../../src/services/trackWait.js";
import { NOW, USER, stubBackend } from "../../src/tools/__fixtures__/swapBackend.js";
import { swapClient } from "../../src/tools/__fixtures__/swapClient.js";
import { everyRun } from "./checks.js";
import { ROUTES, WALLET_TOOLS, type World, keep, prepared, walletSend } from "./world.js";

const MAX_TURNS = 40;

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
    if (name === "wallet_send_transaction") return walletSend(scenario, world);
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
