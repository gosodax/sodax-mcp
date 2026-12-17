/**
 * `sodax_swap_cancel` and `sodax_leverage_cancel`. A cancel only gets the funds back sooner: an intent nobody fills is
 * refunded after its deadline anyway, and every failure here falls back to that. The first call returns the unsigned
 * cancel for the user's wallet, built for the quote's own intent and checked before anyone signs it (the flow's
 * `cancelStep`). The second, with the sent cancel's hash, reads it on its chain, hands it to the relay from a spoke, and
 * keeps it once handed on; track follows it from there. One cancel per quote.
 */

import { cancelPayload, intentHash } from "../../sodax.js";
import type { ChainInfo } from "../../sodaxApi.js";
import { sourceTxHash } from "../chain.js";
import { ActionError, NOUN, type Product } from "../errors.js";
import { afterSend, once } from "../follow.js";
import { ask, callAgain } from "../recovery.js";
import { checkSent } from "../sentTx.js";
import type { CancelStep, Source } from "../sources/types.js";
import { RETRY_AFTER_SEC } from "../states.js";
import type { IntentFlow } from "./flow.js";
import { type IntentRecord, sourceOf } from "./records.js";
import { type NotCancellable, deadlineMs, whyNotCancellable } from "./state.js";
import { intentOnHub, intentRow, relaySent } from "./track.js";

export type CancelState =
  /** No quote for that id here: it expired, or this server restarted. */
  | { status: "not_found"; cancelTxHash?: string }
  | { status: "not_cancellable"; reason: NotCancellable }
  | { status: "ready"; steps: [CancelStep] }
  /** A cancel is kept for the intent: read on its chain where this server can read it, and handed on from a spoke. */
  | { status: "cancelling"; cancelTxHash: string; retryAfterSec: number }
  | { status: "cancelled"; cancelTxHash?: string };

export type CancelResult = {
  txHash: string;
  quoteId: string;
  chain?: ChainInfo;
  intentHash?: string;
  /** A vault deposit or withdraw, from the quote; a swap has none. */
  operation?: IntentRecord["operation"];
} & CancelState;

export type CancelInput = { txHash: string; quoteId: string; cancelTxHash?: string };

/** A sent cancel that isn't one the relay or the hub would act on: the right hash is asked for. */
function wrongCancel(what: string, chain: string, reason: "reverted" | "no_log" | "swap_tx"): ActionError {
  const message = {
    reverted: `That cancel failed on ${chain}.`,
    no_log: `That transaction on ${chain} isn't this ${what}'s cancel.`,
    swap_tx: `That is the ${what}'s own transaction, not its cancel.`,
  }[reason];
  // A cancel that reverted cancelled nothing and nothing was kept: the same call without it builds another, for the
  // user to confirm. Any other is asked for again.
  return reason === "reverted"
    ? new ActionError("INVALID_TX_HASH", message, {
        explain: "Nothing was cancelled, only gas was spent.",
        details: { field: "cancelTxHash", reason },
        recovery: callAgain({ omit: ["cancelTxHash"] }),
      })
    : new ActionError("INVALID_TX_HASH", message, {
        explain: "It is the hash of the cancel transaction the wallet sent.",
        details: { field: "cancelTxHash", reason },
        recovery: ask("cancelTxHash"),
      });
}

const TOO_LATE: CancelState = { status: "not_cancellable", reason: "too_late" };

const cancelling = (cancelTxHash: string): CancelState => ({
  status: "cancelling",
  cancelTxHash,
  retryAfterSec: RETRY_AFTER_SEC,
});

/** What this intent's cancel carries: its call in a spoke's message, its hash in the hub's log. */
function cancelMark(record: IntentRecord, source: Source, product: Product): string {
  if (source.kind === "hub") return intentHash(record.intent);
  const payload = cancelPayload(record.intent);
  if (!payload) {
    throw new ActionError("INTERNAL", `Couldn't work out the cancel this ${NOUN[product]} needs.`, {
      retryable: false,
    });
  }
  return payload;
}

/**
 * Reads a named cancel on its chain and, from a spoke, hands it to the relay. Nothing is kept until then, so after a
 * refusal or a failure that may pass, a corrected hash can still be named.
 */
async function handOn(flow: IntentFlow, record: IntentRecord, source: Source, hash: string): Promise<void> {
  const mark = cancelMark(record, source, flow.product);
  const sent = await checkSent(source, hash, "cancel", mark);
  if (sent === "not_mined" || sent === "unseen") {
    throw new ActionError("CHAIN_UNAVAILABLE", `${source.chain.name} doesn't show that cancel mined yet.`, {
      explain:
        "A sent cancel shows within a few minutes; one that still doesn't after that most likely has another hash, as a sped-up cancel does.",
      details: { field: "cancelTxHash", reason: sent, retryAfterSec: RETRY_AFTER_SEC },
    });
  }
  if (sent !== "ok") {
    throw wrongCancel(NOUN[flow.product], source.chain.name, sent === "reverted" ? "reverted" : "no_log");
  }
  // On the hub the cancel ran where the intent is.
  if (source.kind === "hub") return;
  const data = { address: record.intent.creator, payload: mark };
  if (await relaySent(flow, { record, source, txHash: hash }, data)) return;
  // The relay's answer, not an outage (that throws above): retried once at the deadline, where the same call answers
  // too_late and hands over to track. Retried sooner, it could outlast the retry bound of a long deadline.
  const untilDeadlineSec = Math.ceil((deadlineMs(record) - Date.now()) / 1000);
  throw new ActionError("UPSTREAM_UNAVAILABLE", "The SODAX relay didn't take the cancel.", {
    explain: `Nothing was cancelled yet: unfilled, the ${NOUN[flow.product]}'s funds will be refunded after its deadline.`,
    details: { retryAfterSec: Math.max(untilDeadlineSec, RETRY_AFTER_SEC) },
  });
}

/**
 * Takes a named cancel: the one kept stands, so another named after it is only told of that one. Two named at once
 * are both handed on (the hub runs one), and the first kept stands.
 */
async function takeCancel(flow: IntentFlow, record: IntentRecord, source: Source, hash: string): Promise<string> {
  if (record.cancelTxHash) return record.cancelTxHash;
  await handOn(flow, record, source, hash);
  return (await flow.records.cancelSent(record, hash)).cancelTxHash as string;
}

/** One call at a time for the same arguments: a repeat made meanwhile shares its answer. */
export const cancelIntent = (flow: IntentFlow, input: CancelInput): Promise<CancelResult> =>
  once([flow.product, "cancel", input.quoteId, input.txHash, input.cancelTxHash], () => cancelOnce(flow, input));

async function cancelOnce(flow: IntentFlow, input: CancelInput): Promise<CancelResult> {
  const { quoteId } = input;
  const record = await flow.records.own(quoteId);
  if (!record) {
    const cancelTxHash = input.cancelTxHash?.trim();
    return { txHash: input.txHash.trim(), quoteId, status: "not_found", ...(cancelTxHash && { cancelTxHash }) };
  }
  const source = sourceOf(record);
  const txHash = sourceTxHash(source, input.txHash, flow.product);
  const named = input.cancelTxHash && sourceTxHash(source, input.cancelTxHash, flow.product, "cancelTxHash");
  // The intent's own transaction passes every check a cancel gets on a spoke: it too sent a message to the hub.
  if (named === txHash) throw wrongCancel(NOUN[flow.product], source.chain.name, "swap_tx");
  const base = {
    txHash,
    quoteId,
    chain: source.chain,
    intentHash: intentHash(record.intent),
    ...(record.operation && { operation: record.operation }),
  };
  // Nothing is read, kept or relayed for one its flow serves no cancel for, named hash or not.
  const refusal = flow.cancelRefusal?.(source, record);
  if (refusal) throw refusal;
  try {
    return { ...base, ...(await cancelState(flow, record, source, txHash, named)) };
  } catch (error) {
    // Past the deadline the intent will be refunded: a failure that would be retried ends there.
    if (error instanceof ActionError && error.retryable && Date.now() >= deadlineMs(record)) {
      return { ...base, ...TOO_LATE };
    }
    throw error;
  }
}

async function cancelState(
  flow: IntentFlow,
  record: IntentRecord,
  source: Source,
  txHash: string,
  named: string | undefined,
): Promise<CancelState> {
  // Only a row shown to be this quote's transaction says anything of it (`intentRow`).
  const row = await intentRow(flow, { record, source, txHash });
  const why = whyNotCancellable(row, record.refundRelayedTx === txHash);
  // The intent's own end comes first, whatever cancel was sent.
  if (why === "cancelled" && record.cancelTxHash) return { status: "cancelled", cancelTxHash: record.cancelTxHash };
  if (why === "solved" || why === "cancelled" || why === "refunding") return { status: "not_cancellable", reason: why };
  if (Date.now() >= deadlineMs(record)) return TOO_LATE;
  const kept = named ? await takeCancel(flow, record, source, named) : record.cancelTxHash;
  if (kept) return cancelling(kept);
  if (why) return { status: "not_cancellable", reason: why };
  // The intent is the quote's, so its cancel would undo whichever deposit created it: only this one's is cancelled.
  // Track follows any other, and alerts the operator if its funds are held on the hub.
  if (!row || !(await intentOnHub(record, row))) return { status: "not_cancellable", reason: "not_on_hub_yet" };
  const step = await flow.cancelStep(source, record).catch(error => {
    throw afterSend(error, flow.product);
  });
  return { status: "ready", steps: [step] };
}
