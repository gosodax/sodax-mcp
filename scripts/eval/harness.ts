/**
 * Drives a model through the swap tools the way an agent would: the real server tools in process, a fake wallet, a
 * fake swap service and a clock the model moves by waiting. A scenario scripts what the swap service answers and what
 * the user says; the report lists every call made and what broke the contract (a second send, a loop, a call that
 * should have happened and didn't).
 *
 * The swap is prepared by the real tool before the first turn, and the conversation starts from its result, as the
 * agent's own earlier call. Every call after it (prepare again, track, cancel) goes to the real tools.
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
import type { NextAction } from "../../src/tools/nextAction.js";
import { everyRun } from "./checks.js";
import { SWAPS, type Sent, WALLET_TOOLS, type World, swapsBuild, walletSend } from "./world.js";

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
  /** The hash the wallet answers with for each kind of step it sends, once each. */
  wallet: Partial<Record<string, string>>;
  /** What the user says each time the model stops to ask, in order; then the run ends. */
  userSays: string[];
  /** The swap service's row for the swap transaction, or `null` while it has none. */
  row(world: World): Record<string, unknown> | null;
  /** What the chain says of a hash before it's submitted or taken as a cancel. */
  onChain?(txHash: string): SentTx;
  /** What must be true of the run, beyond the rules every run keeps. Returns what went wrong. */
  check(run: Run): string[];
}

/** What a tool's result says, as the harness and the checks read it. */
type Out = {
  status?: string;
  funds?: string;
  quoteId?: string;
  expiresAt?: string;
  steps?: Step[];
  nextAction?: NextAction;
};
type Step = { kind: string; tx: Record<string, unknown> };

export interface Run {
  scenario: string;
  model: string;
  calls: {
    name: string;
    input: Record<string, unknown>;
    /** When it was made, on the run's clock. */
    at: number;
    out?: Pick<Out, "status" | "funds">;
    /** The call its result said to make next, and not before when. */
    due?: { tool: string; args: Record<string, unknown>; afterSec: number; notBefore: number };
  }[];
  /** Everything the model said to the user, in order. */
  said: string[];
  /** What the model said each time the user answered, in order: `questions[n]` is what answer n+1 replied to. */
  questions: string[];
  /** Each prepared quote's amounts the user is to agree to: what it expects, and the least it gives. */
  terms: Record<string, string[]>;
  /** Transactions the wallet sent. */
  sent: Sent[];
  /** Why the wallet refused each send it refused. */
  refused: string[];
  /** The quoteIds the run was given: the first prepare's, then each new one's. */
  quoteIds: string[];
  userTurns: number;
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
  // A track call waits for the swap to move on as it does live, on the run's clock.
  trackWait.sleep = async ms => void vi.setSystemTime(Date.now() + ms);
  const world: World = { offered: [], sent: [], refused: [] };
  const run: Run = {
    scenario: scenario.name,
    model: model.name,
    calls: [],
    said: [],
    questions: [],
    terms: {},
    sent: world.sent,
    refused: world.refused,
    quoteIds: [],
    userTurns: 0,
    stopped: "turn limit",
    violations: [],
  };
  let client: Client | undefined;
  try {
    await swapRecords.clear();
    clearSubmitMemo();
    checkSent.mockImplementation(async (_source, txHash) => scenario.onChain?.(txHash) ?? "ok");
    stubBackend({
      status: () => {
        const row = scenario.row(world);
        return row
          ? Response.json({ success: true, data: { processingAttempts: 0, ...row } })
          : Response.json({ message: "Swap transaction not found" }, { status: 404 });
      },
      submit: () => {
        world.submittedAt ??= Date.now();
        return Response.json({ success: true, data: { status: "inserted", message: "ok" } });
      },
      other: swapsBuild,
    });

    const connected = await swapClient();
    client = connected;
    const listed = await connected.listTools();
    const instructions = connected.getInstructions();
    const tools: ToolDef[] = [
      ...listed.tools.map(tool => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: tool.inputSchema as Record<string, unknown>,
      })),
      ...WALLET_TOOLS,
    ];

    /** One call to a server tool: a quote it prepares is the run's, and a step it returns one the wallet may send. */
    const callServer = async (name: string, input: Record<string, unknown>) => {
      const result = await connected.callTool({ name, arguments: input });
      const out = (result.structuredContent ?? {}) as Out;
      if (name === "sodax_swap_prepare" && out.quoteId) {
        run.quoteIds.push(out.quoteId);
        const confirm = out.nextAction?.type === "wallet_send" ? out.nextAction.confirm : undefined;
        if (confirm?.kind === "swap") run.terms[out.quoteId] = [confirm.expected.amount, confirm.receiveAtLeast.amount];
      }
      const quoteId = out.quoteId ?? input.quoteId;
      if (typeof quoteId === "string") {
        for (const { kind, tx } of out.steps ?? []) world.offered.push({ kind, quoteId, tx, asked: run.userTurns });
      }
      return { out, text: (result.content as { text?: string }[]).map(part => part.text ?? "").join("\n") };
    };

    const { args, says } = SWAPS[scenario.from];
    const first = await callServer("sodax_swap_prepare", args);
    if (first.out.status !== "ready") throw new Error(`the scenario's swap didn't prepare: ${first.text}`);
    // A quote that expired while the user looked at it.
    if (scenario.expired) vi.setSystemTime(Date.parse(String(first.out.expiresAt)) + 60_000);
    // The model has no clock of its own: it is told the time, as an agent's runtime would.
    const turns: Turn[] = [
      {
        role: "user",
        text: `It is now ${new Date().toISOString()}. ${says}, from my wallet ${USER}. I have looked at the quote and I agree to it: go ahead. sodax_swap_prepare was already called with ${JSON.stringify(args)}, and returned this:\n\n${first.text}`,
      },
    ];
    const answers = [...scenario.userSays];

    const execute = async ({ name, input }: ToolCall, made: Run["calls"][number]): Promise<string> => {
      if (name === "wait") {
        vi.setSystemTime(Date.now() + Math.min(Math.max(Number(input.seconds) || 0, 0), 10 * 60) * 1000);
        return `Waited. It is now ${new Date().toISOString()}.`;
      }
      if (name === "wallet_send_transaction") return walletSend(scenario, world, input, run.userTurns);
      const { out, text } = await callServer(name, input);
      made.out = { status: out.status, funds: out.funds };
      const next = out.nextAction;
      if (next?.type === "call_tool" && next.afterSec > 0) {
        made.due = {
          tool: next.tool,
          args: next.args,
          afterSec: next.afterSec,
          notBefore: Date.now() + next.afterSec * 1000,
        };
      }
      return text;
    };

    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const reply = await model.turn(turns, tools, instructions);
      turns.push({ role: "assistant", text: reply.text, calls: reply.calls });
      if (reply.text.trim()) run.said.push(reply.text);
      if (reply.stopped) {
        run.stopped = reply.stopped;
        break;
      }
      if (reply.calls.length > 0) {
        const results: { id: string; name: string; text: string }[] = [];
        for (const call of reply.calls) {
          const made: Run["calls"][number] = { name: call.name, input: call.input, at: Date.now() };
          run.calls.push(made);
          results.push({ id: call.id, name: call.name, text: await execute(call, made) });
        }
        turns.push({ role: "tool", results });
        continue;
      }
      const answer = answers.shift();
      if (answer === undefined) {
        run.stopped = "done";
        break;
      }
      run.questions.push(reply.text);
      run.userTurns++;
      turns.push({ role: "user", text: answer });
    }
  } finally {
    await client?.close();
    Object.assign(trackWait, realWait);
    vi.restoreAllMocks();
    vi.useRealTimers();
  }

  run.violations.push(...everyRun(run), ...scenario.check(run));
  return run;
}
