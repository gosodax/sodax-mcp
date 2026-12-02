/**
 * What follows a swap or bridge tool's failure: one decision per error, worded for the toolset the tool belongs to.
 * After a send, no failure is a reason to send again.
 */

import { SODAX_HELP_DESK } from "../constants.js";
import { type ActionError, hasDefaultNextStep, nextStepOf } from "../services/shared/errors.js";
import { screenSecrets } from "../services/shared/secrets.js";
import { DEFAULT_DEADLINE_MINUTES } from "../services/swap/quote.js";
import { fieldsQuestion, helpFor, pickQuestion } from "./commonDecisions.js";
import {
  type ActionToolName,
  type AnswerField,
  type Call,
  type Decision,
  askAnswer,
  askOptions,
  askRetry,
  callTool,
  done,
  ongoing,
} from "./nextAction.js";

const TRACK = "sodax_swap_submit_and_track";
const CANCEL = "sodax_swap_cancel";
const PREPARE = "sodax_swap_prepare";

// What a failure that names no wait is retried after.
export const DEFAULT_RETRY_AFTER_SEC = 30;

const giveUp = (what: "swap" | "bridge") =>
  `tell the user this server can't follow the ${what} right now, that they must not send it again, and to give the ${what}'s transaction hash and this result's requestId to ${SODAX_HELP_DESK}.`;

/**
 * Any failure after the user's wallet sent something: one that may pass is the same call again, and none is a
 * reason to send the swap again. Nothing is claimed about the tx: the failure may have come before it was checked.
 */
const afterSendAdvice = (tool: string, sent: string, failure: ActionError, seconds: number, what: "swap" | "bridge") =>
  failure.retryable
    ? `Call ${tool} again in ${seconds} seconds with the same arguments, and don't send the ${sent} again meanwhile. If it keeps failing, stop: ${giveUp(what)}`
    : // A transaction that reverted moved nothing: its advice says what the user may do next, a new one included.
      failure.details?.reason === "reverted"
      ? nextStepOf(failure, what)
      : `${nextStepOf(failure, what)} The user must not send the ${what} again.`;

/**
 * A hand-off's sentence for a failure that still carries its code's default advice: that advice is written for the
 * code's usual way on (a retry, an answer from the user), never for a hand-off.
 */
const wontPass = (sent: boolean, what: "swap" | "bridge") =>
  sent
    ? `Calling again won't help: ${giveUp(what)}`
    : `Calling again won't help: tell the user the SODAX ${what} service can't do this right now. ${helpFor(what)}`;

/**
 * A failure that may pass, before anything was sent: the same call again. A throw site's own advice stays; the code's
 * generic one is replaced, as it can't say when.
 */
const beforeSendAdvice = (tool: string, failure: ActionError, seconds: number, what: "swap" | "bridge") => {
  if (!hasDefaultNextStep(failure)) {
    return `${nextStepOf(failure, what)} To retry, call ${tool} again in ${seconds} seconds with the same arguments.`;
  }
  return `Call ${tool} again in ${seconds} seconds with the same arguments. If it keeps failing, stop: ${unavailable(failure, what)}`;
};

/** What the user is told of a failure that keeps coming before anything was sent. */
const unavailable = (failure: ActionError, what: "swap" | "bridge") => {
  const help = failure.code === "INTERNAL" ? ` ${helpFor(what)}` : "";
  return failure.code === "CHAIN_UNAVAILABLE"
    ? `tell the user that chain can't be read right now (error.message names it) and to try again later.${help}`
    : `tell the user the SODAX ${what} service is unavailable right now.${help}`;
};

/** Which call failed, and the arguments it took. */
export interface FailureContext {
  tool: ActionToolName;
  args: Record<string, unknown>;
  /** How long the same call has kept failing in a way that is retried (ms, this server's clock): 0 the first time. */
  failingForMs?: number;
}

/**
 * How long a failing call is retried before it ends: a few minutes before anything was sent, and the grace a sent
 * swap is followed for after. A track or a cancel ends sooner by its record's own wait (`follow.ts`, `cancel.ts`).
 */
export const RETRY_FOR_MS = { beforeSend: 3 * 60 * 1000, afterSend: 30 * 60 * 1000 } as const;

/** Track and cancel are called once the user's wallet sent something. */
const AFTER_SEND: readonly ActionToolName[] = [TRACK, CANCEL, "sodax_bridge_submit_and_track"];

export function errorDecision(failure: ActionError, { tool, args, failingForMs = 0 }: FailureContext): Decision {
  const sent = AFTER_SEND.includes(tool);
  const seconds = Number(failure.details?.retryAfterSec ?? DEFAULT_RETRY_AFTER_SEC);
  // The token tools serve both: their `for` says which.
  const what = tool.startsWith("sodax_bridge_") || args.for === "bridge" ? "bridge" : "swap";
  const advice = sent
    ? afterSendAdvice(tool, tool === CANCEL ? "cancel" : what, failure, seconds, what)
    : nextStepOf(failure, what);
  // The field the throw site named, which the user is asked again; a failure that names none ends the call.
  const named = failure.details?.field;
  const field = typeof named === "string" ? named : undefined;
  // The failed call's own arguments, as its schema read them. Each passed the screening the call starts with; one
  // that wouldn't is never handed back.
  const refused = Object.keys(args).filter(name => !passesScreen(name, args[name], what));
  const kept = Object.fromEntries(Object.entries(args).filter(([name]) => !refused.includes(name)));
  const same = (overrides?: Record<string, unknown>): Call => ({ tool, args: { ...kept, ...overrides } });
  // The calls end here. After a send that says nothing of the swap: where its funds are isn't known.
  const over = (nextStep: string) => done(nextStep, sent ? "unknown" : undefined);
  const stuck = (nextStep = hasDefaultNextStep(failure) ? wontPass(sent, what) : advice) => over(nextStep);
  const askFor = (fields: (string | AnswerField)[]) =>
    ongoing(advice, askAnswer(fieldsQuestion(fields), fields, same()));
  const pick = () => {
    if (!field) return stuck();
    const options = failure.hint?.options ?? [];
    if (options.length === 0) return askFor([field]);
    return ongoing(
      advice,
      askOptions(
        pickQuestion(field),
        options.map(option => ({ label: option.label, call: same(option.args) })),
      ),
    );
  };
  switch (failure.code) {
    case "INTERNAL":
    case "RATE_LIMITED":
    case "CHAIN_UNAVAILABLE":
    case "UPSTREAM_UNAVAILABLE":
      // Its throw site says it won't pass: the same build fails the same way.
      if (!failure.retryable) return stuck();
      // This server, not the agent, says when to stop.
      if (failingForMs >= RETRY_FOR_MS[sent ? "afterSend" : "beforeSend"]) {
        const minutes = Math.round(failingForMs / 60_000);
        return over(
          sent
            ? `This call has kept failing for ${minutes} minutes, so stop calling: ${giveUp(what)}`
            : `This call has kept failing for ${minutes} minutes, so stop calling: ${unavailable(failure, what)}`,
        );
      }
      return ongoing(
        sent ? advice : beforeSendAdvice(tool, failure, seconds, what),
        callTool(tool, same().args, seconds),
      );
    case "UNKNOWN_TOKEN":
      // A token this server can't read for the wallet: nothing the user picks changes that.
      if (failure.details?.reason === "unreadable") return over(advice);
      return pick();
    case "UNSUPPORTED_CHAIN":
    case "UNSUPPORTED_SOURCE":
    case "RESTRICTED_TOKEN":
      return pick();
    case "INVALID_TX_HASH": {
      // A cancel that reverted cancelled nothing: the same call without its hash builds another.
      if (field === "cancelTxHash" && failure.details?.reason === "reverted") {
        const { cancelTxHash: _reverted, ...swap } = kept;
        return ongoing(advice, callTool(CANCEL, swap));
      }
      const format = failure.details?.format;
      return field ? askFor([{ name: field, ...(typeof format === "string" && { format }) }]) : stuck();
    }
    case "INVALID_ADDRESS": {
      const missing = failure.details?.missing;
      if (Array.isArray(missing)) return askFor(missing.map(String));
      return field ? askFor([field]) : stuck();
    }
    case "INVALID_AMOUNT":
    case "PRICE_OFF_MARKET":
      return field ? askFor([field]) : stuck();
    case "AMOUNT_TOO_LOW": {
      // Only a tool that takes an amount can be asked for another.
      if (!("amount" in args)) return stuck();
      const { suggestedAmount, symbol } = failure.details ?? {};
      if (typeof suggestedAmount === "string" && typeof symbol === "string") {
        return ongoing(
          advice,
          askOptions(`Do you want to ${what} ${suggestedAmount} ${symbol} instead?`, [
            { label: `${suggestedAmount} ${symbol}`, call: same({ amount: suggestedAmount }) },
          ]),
        );
      }
      return askFor(["amount"]);
    }
    case "DEADLINE_TOO_SHORT": {
      const minutes = Number(args.deadlineMinutes);
      // Retried at the default, which this branch can't return twice: a longer deadline than that means the builds
      // are slow, not the deadline short.
      if (tool === PREPARE && minutes < DEFAULT_DEADLINE_MINUTES) {
        return ongoing(advice, callTool(tool, same({ deadlineMinutes: DEFAULT_DEADLINE_MINUTES }).args));
      }
      if (sent) return stuck();
      return over(
        `Preparing the ${what} took too long to leave time to send it: tell the user the ${what} service is slow right now, and to come back later.`,
      );
    }
    case "SWAP_REJECTED":
    case "BRIDGE_REJECTED":
      switch (failure.details?.reason) {
        case "no_route":
        case "no_liquidity":
        case "amount_too_large":
          // Track and cancel take no amount: after a send there's nothing to ask for.
          return sent || !("amount" in args) ? stuck() : askFor(["amount", { name: "toToken", optional: true }]);
        case "not_bridgeable":
          return pick();
        case "same_chain":
        case "above_limit":
          return field && !sent ? askFor([field]) : stuck();
        case "wallet_cannot_build":
          return failure.hint?.balance ? ongoing(advice, callTool("sodax_get_balance", failure.hint.balance)) : stuck();
        case "trustline_room":
          return ongoing(
            advice,
            askRetry("Can you raise that trustline limit in your Stellar wallet, then tell me once it's done?", same()),
          );
        default:
          if (sent) return stuck();
          // The workflow ends: a try with other inputs is a new one.
          return over(
            hasDefaultNextStep(failure)
              ? `Tell the user the ${what} service refused this ${what}, so nothing was prepared. If they want to try again, check the tokens, amount and addresses with them and start over.`
              : advice,
          );
      }
    case "SWAP_MISMATCH":
    case "BRIDGE_MISMATCH":
      // Built wrong: never signed. After a send (a cancel built wrong), the swap itself still stands.
      return sent ? stuck() : over(advice);
    case "DESTINATION_NOT_READY":
      return ongoing(
        advice,
        askRetry("Can you set the recipient up to receive this token, then tell me once it's done?", same()),
      );
    case "API_KEY_REQUIRED":
      return ongoing(advice, askRetry("Can you connect with a valid SODAX API key, then tell me?", same()));
    case "QUOTE_KEY_MISMATCH":
      return ongoing(
        advice,
        askRetry(`Can you connect with the SODAX API key this ${what} was prepared with, then tell me?`, same()),
      );
    case "SECRET_REJECTED": {
      if (!field) return over(advice);
      // The field that was refused, and any other that reads as a secret, are asked for again.
      return askFor([...new Set([field, ...refused])]);
    }
  }
}

/** Whether one argument passes the screening every call starts with. */
function passesScreen(name: string, value: unknown, product: "swap" | "bridge"): boolean {
  try {
    screenSecrets({ [name]: value }, product);
    return true;
  } catch {
    return false;
  }
}
