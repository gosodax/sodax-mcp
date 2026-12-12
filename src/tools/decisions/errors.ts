/**
 * What follows a swap or bridge tool's failure. The one place a failure's way on is decided: its recovery (the throw
 * site's intent, or its code's) is bound to the call that failed, checked against the inputs of the tools this
 * connection serves and against where the swap or bridge stands, and only then said, as the sentence and the action
 * together. Nothing here reads a failure's details to guess what to do; they are for the agent and the logs.
 *
 * After a send, no failure leads to a call that prepares or sends anything again, or that changes what was sent.
 */

import type { z } from "zod";
import { SODAX_HELP_DESK } from "../../constants.js";
import { logger } from "../../services/logger.js";
import { type ActionError, NOUN, type Product, SERVICE } from "../../services/shared/errors.js";
import { type AskedField, type CallChange, recoveryOf } from "../../services/shared/recovery.js";
import { screenSecrets } from "../../services/shared/secrets.js";
import {
  type ActionToolName,
  type Call,
  type Decision,
  askAnswer,
  askOptions,
  askRetry,
  callTool,
  done,
  ongoing,
} from "../nextAction.js";
import { fieldsQuestion, helpFor, pickQuestion } from "./common.js";
import { AFTER_SEND } from "./products.js";

const BALANCE = "sodax_get_balance";

// What a failure that names no wait is retried after, and the longest wait one may name (as a Retry-After is read).
export const DEFAULT_RETRY_AFTER_SEC = 30;
const MAX_RETRY_AFTER_SEC = 3600;

/** The input a tool this connection serves takes, by its name: `undefined` for one it doesn't serve. */
export type ToolInputs = (tool: string) => z.ZodObject<z.ZodRawShape> | undefined;

/** Which call failed, the arguments it took, and what this connection serves. */
export interface FailureContext {
  tool: ActionToolName;
  /** The toolset the call was made for: a token tool's is its connection's, or the bridge's when `for` says so. */
  product: Product;
  args: Record<string, unknown>;
  inputs: ToolInputs;
  /** How long the same call has kept failing in a way that is retried (ms, this server's clock): 0 the first time. */
  failingForMs?: number;
}

/**
 * How long a failing call is retried before it ends: a few minutes before anything was sent, and the grace a sent
 * swap is followed for after. A track or a cancel ends sooner by its record's own wait (`follow.ts`, `cancel.ts`).
 */
export const RETRY_FOR_MS = { beforeSend: 3 * 60 * 1000, afterSend: 30 * 60 * 1000 } as const;

/** What a call after a send may name: what follows the transaction sent, and a read. Never a prepare or a send. */
const AFTER_SEND_TARGETS: readonly string[] = [...AFTER_SEND, BALANCE];
/** What a swap or a bridge is made of: nothing after a send may ask for or change them. */
const ECONOMIC: readonly string[] = [
  "vault",
  "unit",
  "fromChain",
  "fromToken",
  "toChain",
  "toToken",
  "amount",
  "fromAddress",
  "toAddress",
  "slippageBps",
  "deadlineMinutes",
];

/** A failure's way on, bound to calls this connection can make and checked: what is said to the agent. */
type Resolved =
  | { kind: "retry"; call: Call; afterSec: number }
  | { kind: "ask"; fields: AskedField[]; call: Call }
  | { kind: "pick"; question: string; options: { label: string; call: Call }[] }
  | { kind: "user_acts"; question: string; resume?: Call }
  | { kind: "call"; call: Call; change: CallChange }
  | { kind: "balance"; call: Call }
  | { kind: "end"; why: "over" | "kept_failing" };

export function errorDecision(failure: ActionError, context: FailureContext): Decision {
  const { product } = context;
  return render(failure, context, product, resolve(failure, context, product));
}

/** Whether one argument passes the screening every call starts with. */
function passesScreen(name: string, value: unknown, product: Product): boolean {
  try {
    screenSecrets({ [name]: value }, product);
    return true;
  } catch {
    return false;
  }
}

const without = (args: Record<string, unknown>, names: readonly string[]) =>
  Object.fromEntries(Object.entries(args).filter(([name]) => !names.includes(name)));

const changed = (args: Record<string, unknown>, { set = {}, omit = [] }: CallChange) => ({
  ...without(args, omit),
  ...set,
});

function retryAfterSec(failure: ActionError): number {
  const named = Number(failure.details?.retryAfterSec);
  if (!Number.isFinite(named)) return DEFAULT_RETRY_AFTER_SEC;
  return Math.min(Math.max(Math.ceil(named), 1), MAX_RETRY_AFTER_SEC);
}

function resolve(failure: ActionError, context: FailureContext, product: Product): Resolved {
  const { tool, args, inputs, failingForMs = 0 } = context;
  const sent = AFTER_SEND.includes(tool);
  // The failed call's own arguments, as its schema read them, without any the screening refuses: one of those is
  // never handed back, and is asked for again where the recovery asks for anything.
  const refused = Object.keys(args).filter(name => !passesScreen(name, args[name], product));
  const kept = without(args, refused);
  const same = (change: CallChange = {}): Call => ({ tool, args: changed(kept, change) });

  /** Why `call` can't be made, if it can't; `asked` are arguments the user is to give, absent from its args. */
  const unfit = (call: Call, asked: readonly string[] = [], touched: readonly string[] = []): string | undefined => {
    const schema = inputs(call.tool);
    if (!schema) return `${call.tool} isn't served on this connection`;
    if (sent && !AFTER_SEND_TARGETS.includes(call.tool)) return `${call.tool} after a send`;
    if (sent && [...asked, ...touched].some(name => ECONOMIC.includes(name))) return "a swap's terms after a send";
    const unknown = asked.filter(name => !(name in schema.shape));
    if (unknown.length > 0) return `${call.tool} takes no ${unknown.join(", ")}`;
    if (Object.entries(call.args).some(([name, value]) => !passesScreen(name, value, product))) return "a secret";
    const mask = Object.fromEntries(asked.map(name => [name, true as const]));
    const parsed = schema.omit(mask).strict().safeParse(without(call.args, asked));
    return parsed.success
      ? undefined
      : `${call.tool} args: ${parsed.error.issues.map(i => i.path.join(".")).join(", ")}`;
  };
  // A recovery that doesn't fit the call it came from is this server's bug: it ends the calls, and is logged.
  const fault = (problem: string): Resolved => {
    logger.error(
      { tool, "error.code": failure.code, problem },
      "A failure's recovery doesn't fit the call it came from",
    );
    return { kind: "end", why: "over" };
  };

  const recovery = recoveryOf(failure, product);
  switch (recovery.kind) {
    case "retry": {
      if (failingForMs >= RETRY_FOR_MS[sent ? "afterSend" : "beforeSend"]) return { kind: "end", why: "kept_failing" };
      const call = same();
      const problem = unfit(call);
      return problem ? fault(problem) : { kind: "retry", call, afterSec: retryAfterSec(failure) };
    }
    case "ask": {
      const fields = [
        ...recovery.fields,
        ...refused.filter(name => !recovery.fields.some(field => field.name === name)).map(name => ({ name })),
      ];
      const call = same();
      const problem = unfit(
        call,
        fields.map(field => field.name),
        fields.map(field => field.name),
      );
      return problem ? fault(problem) : { kind: "ask", fields, call };
    }
    case "pick": {
      const options = recovery.choices.map(choice => ({ label: choice.label, call: same(choice.change) }));
      for (const [i, choice] of recovery.choices.entries()) {
        const touched = [...Object.keys(choice.change.set ?? {}), ...(choice.change.omit ?? [])];
        const problem =
          unfit(options[i].call, [], touched) ??
          (passesScreen("label", choice.label, product) ? undefined : "a secret in a label");
        if (problem) return fault(problem);
      }
      return { kind: "pick", question: recovery.question ?? pickQuestion(recovery.field), options };
    }
    case "user_acts": {
      if (recovery.after === "end") return { kind: "user_acts", question: recovery.question };
      const resume = same();
      const problem = unfit(resume);
      return problem ? fault(problem) : { kind: "user_acts", question: recovery.question, resume };
    }
    case "call": {
      const { target } = recovery;
      if (target.tool === "balance") {
        const call: Call = { tool: BALANCE, args: { ...target.args } };
        const problem = unfit(call);
        return problem ? fault(problem) : { kind: "balance", call };
      }
      const call = same(target.change);
      const problem = unfit(call, [], [...Object.keys(target.change.set ?? {}), ...(target.change.omit ?? [])]);
      return problem ? fault(problem) : { kind: "call", call, change: target.change };
    }
    case "end":
      return { kind: "end", why: "over" };
  }
}

const giveUp = (what: Product) =>
  `tell the user this server can't follow the ${NOUN[what]} right now, that they must not send it again, and to give the ${NOUN[what]}'s transaction hash and this result's requestId to ${SODAX_HELP_DESK}.`;

// The service a prepare reads: a money market action's is the hub's pool, not the relay that follows it once sent.
const PREPARED_BY: Record<Product, string> = { ...SERVICE, moneyMarket: "money market" };

/** What the user is told of a failure that kept coming before anything was sent. */
const unavailable = (failure: ActionError, what: Product) =>
  failure.code === "CHAIN_UNAVAILABLE"
    ? "tell the user that chain can't be read right now (error.message names it) and to try again later."
    : `tell the user the SODAX ${PREPARED_BY[what]} service is unavailable right now and to try again later.`;

/** A change to a call, in words: "with deadlineMinutes set to 15", "without cancelTxHash". */
const changeText = ({ set = {}, omit = [] }: CallChange) =>
  [
    ...Object.entries(set).map(([name, value]) => `with ${name} set to ${value}`),
    ...omit.map(name => `without ${name}`),
  ].join(" and ");

/** The sentence and the action, from the one resolved way on: they can't disagree. */
function render(
  failure: ActionError,
  { tool, failingForMs = 0 }: FailureContext,
  what: Product,
  resolved: Resolved,
): Decision {
  const sent = AFTER_SEND.includes(tool);
  const facts = failure.explain ? `${failure.message} ${failure.explain}` : failure.message;
  // After a send, every way on says the user must not send it again: but after the one that failed on chain, which
  // moved nothing. An end says it in its hand-off.
  const noResend = sent && !failure.nothingSent ? ` The user must not send the ${NOUN[what]} again.` : "";
  // A bug: someone at SODAX should look, so the user is told where to ask, retried or not.
  const bugHelp = failure.code === "INTERNAL" ? ` ${helpFor(what)}` : "";
  switch (resolved.kind) {
    case "retry":
      return ongoing(
        `${facts} Call ${tool} again in about ${resolved.afterSec} seconds with the same arguments; this server says when to stop.${noResend}${bugHelp}`,
        callTool(resolved.call.tool, resolved.call.args, resolved.afterSec),
      );
    case "ask": {
      const needed = resolved.fields.filter(field => !field.optional).map(field => field.name);
      const optional = resolved.fields.filter(field => field.optional).map(field => field.name);
      const them = resolved.fields.length > 1 ? "them" : "it";
      const also = optional.length > 0 ? ` (and ${optional.join(" and ")}, if they name one)` : "";
      return ongoing(
        `${facts} Ask the user for ${needed.join(" and ")}${also}, then call ${tool} again with ${them}.${noResend}`,
        askAnswer(fieldsQuestion(resolved.fields, resolved.call), resolved.fields, resolved.call),
      );
    }
    case "pick":
      return ongoing(
        `${facts} Ask the user "${resolved.question}", then make the call their pick names.${noResend}`,
        askOptions(resolved.question, resolved.options),
      );
    case "user_acts":
      if (!resolved.resume) return done(`${facts} Tell the user: ${resolved.question}`, sent ? "unknown" : undefined);
      return ongoing(
        `${facts} Ask the user to see to it, then call ${tool} again with the same arguments once they have.${noResend}`,
        askRetry(resolved.question, resolved.resume),
      );
    case "call":
      return ongoing(
        `${facts} Call ${tool} again ${changeText(resolved.change)}.${noResend}`,
        callTool(resolved.call.tool, resolved.call.args),
      );
    case "balance":
      return ongoing(
        `${facts} Call ${BALANCE} with these arguments to see what the wallet holds there: if it falls short, tell the user what's missing; if not, that this can't be built right now and to try again later.${noResend}`,
        callTool(resolved.call.tool, resolved.call.args),
      );
    case "end": {
      const stop =
        resolved.why === "kept_failing"
          ? `This call has kept failing for ${Math.round(failingForMs / 60_000)} minutes, so stop calling:`
          : "Calling again won't help:";
      if (sent) return done(`${facts} ${stop} ${giveUp(what)}`, "unknown");
      return done(
        resolved.why === "kept_failing"
          ? `${facts} ${stop} ${unavailable(failure, what)}${bugHelp}`
          : `${facts} ${stop} tell the user. ${helpFor(what)}`,
      );
    }
  }
}
