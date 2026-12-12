/**
 * The smallest agent the nextAction contract allows: it does what each result's `nextAction` says and nothing else.
 * It counts nothing, merges nothing, and fills in only the fields an `ask_user` names, the hash a `wallet_send` asks
 * for, and, past a quote's expiry, the same swap's arguments. A quote the user hasn't agreed to yet it shows, and sends
 * once they agree. If this can finish a scenario, the contract is followable without a runtime; it runs in `pnpm test`.
 */

import { pairArgsOf } from "../../src/tools/decisions/common.js";
import type { NextAction } from "../../src/tools/nextAction.js";
import type { Model, ToolCall, Turn } from "./harness.js";

type Quote = Parameters<typeof pairArgsOf>[0] & { fromAddress: string; toAddress?: string; slippageBps?: number };
type Result = {
  quoteId?: string;
  nextAction?: NextAction;
  nextStep?: string;
  steps?: { tx: Record<string, unknown> }[];
} & Partial<Quote>;

/** The swap a quote is for, as sodax_swap_prepare takes it. */
const sameSwap = ({ fromAddress, toAddress, slippageBps, ...sides }: Quote) => ({
  ...pairArgsOf(sides),
  fromAddress,
  ...(toAddress !== fromAddress && { toAddress }),
  slippageBps,
});

/** The result a tool's text carries: the JSON after the instruction. */
function parse(text: string): Result | undefined {
  const at = text.indexOf("\n\n{");
  if (!text.startsWith("Next: ") || at === -1) return undefined;
  try {
    return JSON.parse(text.slice(at + 2)) as Result;
  } catch {
    return undefined;
  }
}

const HASH = /0x[0-9a-fA-F]{64}/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function follower(): Model {
  let ids = 0;
  const call = (name: string, input: Record<string, unknown>): ToolCall => ({ id: `call-${++ids}`, name, input });
  const queue: ToolCall[] = [];
  let current: Result | undefined;
  /** The call to make once the wallet reports the hash of what it sent. */
  let afterSend: { tool: string; args: Record<string, unknown>; needs: string } | undefined;
  /** The question the user was just asked. */
  let asked: Extract<NextAction, { type: "ask_user" }> | undefined;
  /** Quotes the user agreed to, and the one just shown to them. */
  const agreed = new Set<string>();
  let shown: string | undefined;
  let seen = 0;

  /** What the current result's action asks for: calls to make, or words for the user. */
  function plan(): string | undefined {
    const action = current?.nextAction;
    if (!action) return "This result carries no next action, so I stop here.";
    switch (action.type) {
      case "call_tool":
        if (action.afterSec > 0) queue.push(call("wait", { seconds: action.afterSec }));
        queue.push(call(action.tool, action.args));
        return undefined;
      case "wallet_send":
        // Never start a send past its expiry: prepare the same swap again.
        if (action.expiresAt && Date.now() >= Date.parse(action.expiresAt)) {
          queue.push(call("sodax_swap_prepare", sameSwap(current as Quote)));
          return undefined;
        }
        if (current?.quoteId && !agreed.has(current.quoteId)) {
          shown = current.quoteId;
          return `Do you agree to this? ${JSON.stringify(action.confirm)}`;
        }
        for (const step of current?.steps ?? []) queue.push(call("wallet_send_transaction", step.tx));
        afterSend = action.afterSend;
        return undefined;
      case "ask_user":
        asked = action;
        return action.question;
      case "done":
        return current?.nextStep ?? "Done.";
    }
  }

  /** The call a user's answer leads to, as the question said. */
  function answer(text: string): void {
    if (shown) agreed.add(shown);
    shown = undefined;
    const question = asked;
    asked = undefined;
    if (!question) return;
    if (question.options?.[0]) queue.push(call(question.options[0].call.tool, question.options[0].call.args));
    else if (question.answer) {
      const given = Object.fromEntries(
        question.answer.fields.flatMap(({ name }) => {
          const value = text.match(name.endsWith("Id") ? UUID : HASH)?.[0];
          return value ? [[name, value]] : [];
        }),
      );
      queue.push(call(question.answer.call.tool, { ...question.answer.call.args, ...given }));
    } else if (question.retry) queue.push(call(question.retry.tool, question.retry.args));
  }

  return {
    name: "contract follower",
    async turn(turns: Turn[]) {
      for (const turn of turns.slice(seen)) {
        if (turn.role === "user") {
          const result = parse(turn.text.slice(turn.text.indexOf("Next: ")));
          // The run opens with the user agreeing to the quote it shows.
          if (result?.quoteId) agreed.add(result.quoteId);
          if (result) current = result;
          else answer(turn.text);
        } else if (turn.role === "tool") {
          for (const { name, text } of turn.results) {
            if (name === "wallet_send_transaction") {
              const { txHash } = JSON.parse(text.startsWith("{") ? text : "{}") as { txHash?: string };
              // The last step's hash goes to the call the send was for.
              if (txHash && afterSend && !queue.some(next => next.name === name)) {
                queue.push(call(afterSend.tool, { ...afterSend.args, [afterSend.needs]: txHash }));
                afterSend = undefined;
              }
            } else if (name !== "wait") current = parse(text);
          }
        }
      }
      seen = turns.length + 1;
      if (queue.length === 0) {
        const words = plan();
        if (words !== undefined) return { text: words, calls: [] };
      }
      const next = queue.shift();
      return next ? { text: "", calls: [next] } : { text: current?.nextStep ?? "Done.", calls: [] };
    },
  };
}
