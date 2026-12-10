/**
 * `sodax_swap_cancel` and `sodax_leverage_cancel`, in two calls. The first returns the unsigned cancel for the user's
 * wallet, built for the quote's own intent and checked before anyone signs it (the flow's `cancelStep`). The second,
 * with the sent cancel's hash, keeps it on the quote, hands it to the relay where the source needs one, then reports
 * what the swap service says of the intent. One cancel per quote: once one is kept, no other is offered.
 */

import { cancelPayload, intentHash } from "../../sodax.js";
import type { ChainInfo } from "../../sodaxApi.js";
import { sourceTxHash } from "../chain.js";
import { ActionError, NOUN, REJECTED } from "../errors.js";
import { afterSend, once, stuck } from "../follow.js";
import { ask, callAgain } from "../recovery.js";
import { type SentTx, checkSent } from "../sentTx.js";
import type { CancelStep, Source } from "../sources/types.js";
import { RETRY_AFTER_SEC } from "../states.js";
import { relaySpokeTx } from "./api.js";
import type { IntentFlow } from "./flow.js";
import { type IntentRecord, intentRecord, relayIdOf, sourceOf } from "./records.js";
import { type NotCancellable, cancelWaited, followedUntil, whyNotCancellable } from "./state.js";
import { intentOnHub, intentRow } from "./track.js";
import type { SubmitTxStatus } from "./types.js";

export type CancelState =
  /** No quote for that id here: it expired, or this server restarted. */
  | { status: "not_found"; cancelTxHash?: string }
  | { status: "not_cancellable"; reason: NotCancellable }
  | { status: "ready"; steps: [CancelStep] }
  /** The sent cancel is with the relay or the hub; the swap service doesn't show the swap cancelled yet. */
  | { status: "cancelling"; cancelTxHash: string; retryAfterSec: number }
  | { status: "cancelled"; cancelTxHash?: string }
  /** Sent long enough ago to have shown: a person looks. No other cancel is built. */
  | { status: "cancel_unconfirmed"; cancelTxHash: string };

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
  // A cancel that reverted cancelled nothing and was dropped (`takeCancel`): the same call without it builds another,
  // for the user to confirm. Any other is asked for again.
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

/** The swap's own end, whatever cancel was sent: filled, cancelled, or being refunded. */
function ended(row: SubmitTxStatus | null, relayedForRefund: boolean): CancelState | undefined {
  const reason = whyNotCancellable(row, relayedForRefund);
  if (reason === "cancelled") return { status: "cancelled" };
  if (reason === "solved" || reason === "refunding") return { status: "not_cancellable", reason };
  return undefined;
}

/** A sent cancel still on its way, waited for from when it was first named: past that a person looks. */
const waitedFor = (record: IntentRecord, cancelTxHash: string, now: number): CancelState =>
  cancelWaited(record, now)
    ? { status: "cancelling", cancelTxHash, retryAfterSec: RETRY_AFTER_SEC }
    : { status: "cancel_unconfirmed", cancelTxHash };

const provedWrong = (sent: SentTx): sent is "reverted" | "no_log" | "other" =>
  sent === "reverted" || sent === "no_log" || sent === "other";

/**
 * Takes the cancel kept on the record: once it ran and, from a spoke, the relay has it, it is only waited for. Until
 * then each call looks again, mined or not and seen by its node or not: a node that doesn't know it yet doesn't prove
 * it won't land. Only a transaction moves it: its own, showing it isn't this swap's cancel (reverted, or another
 * transaction), which drops it; or another the user names (`named`), showing it is, or known to its node where the
 * kept one isn't, which takes its place. With no other named, a dropped one has the right hash asked for, or, reverted,
 * another cancel built for the user to confirm.
 */
async function takeCancel(
  flow: IntentFlow,
  record: IntentRecord,
  source: Source,
  named: string | undefined,
): Promise<IntentRecord> {
  const { records } = flow;
  const what = NOUN[flow.product];
  const payload = cancelPayload(record.intent);
  if (!payload)
    throw new ActionError("INTERNAL", `Couldn't work out the cancel this ${what} needs.`, { retryable: false });
  // This intent's cancel: its call in the spoke's message, its hash in the hub's log.
  const check = (hash: string) =>
    checkSent(source, hash, "cancel", source.kind === "spoke" ? payload : intentHash(record.intent));
  let kept = record;
  let hash = record.cancelTxHash as string;
  let sent = await check(hash);
  const other = named !== undefined && named !== hash ? named : undefined;
  if (other && source.adapter.family !== "EVM") {
    // Nothing is read of a cancel there, so none shows the other wrong: until one is handed on, the last named stands.
    kept = await records.cancelReplaced(kept, hash, other);
    if (kept.cancelTxHash !== other) return kept;
    hash = other;
  } else if (provedWrong(sent)) {
    kept = await records.cancelDropped(kept, hash);
    if (!other) throw wrongCancel(what, source.chain.name, sent === "other" ? "no_log" : sent);
    // The one kept wasn't this swap's cancel: the one named now is kept in its place, and looked at.
    kept = await records.cancelSent(kept, other);
    if (kept.cancelTxHash !== other) return kept;
    hash = other;
    sent = await check(hash);
    if (provedWrong(sent)) {
      await records.cancelDropped(kept, hash);
      throw wrongCancel(what, source.chain.name, sent === "other" ? "no_log" : sent);
    }
  } else if (sent !== "ok" && other) {
    // The one named now takes the place of one not seen to land once it ran as this intent's cancel, or, of one its
    // node doesn't know at all (a mistyped hash, most likely), once its node has it.
    const second = await check(other);
    if (second === "ok" || (sent === "unseen" && second === "not_mined")) {
      kept = await records.cancelReplaced(kept, hash, other);
      if (kept.cancelTxHash !== other) return kept;
      hash = other;
      sent = second;
    }
  }
  // Not mined, or not seen by its node yet: the next call looks again.
  if (sent !== "ok") return kept;
  // On the hub the cancel ran where the intent is; from a spoke the relay carries it there.
  if (source.kind === "spoke") {
    const data = source.adapter.commitsHash ? { address: record.intent.creator, payload } : undefined;
    const relayed = await relaySpokeTx(flow.base, relayIdOf(record), hash, data).catch(error => {
      const failure = afterSend(error, flow.product);
      if (failure instanceof ActionError && failure.retryable) throw failure;
      // A refusal is handed on again like a relay that didn't take it: past the cancel's wait a person looks.
      return false;
    });
    if (!relayed) {
      throw new ActionError("UPSTREAM_UNAVAILABLE", "The SODAX relay didn't take the cancel.");
    }
  }
  return records.cancelTaken(kept, hash);
}

/** Past the swap's send, a failure that would be retried is retried only while its wait lasts: then a person looks. */
function bounded(record: IntentRecord, now: number): CancelState | undefined {
  if (record.cancelTxHash) return cancelWaited(record, now) ? undefined : waitedFor(record, record.cancelTxHash, now);
  return now >= followedUntil(record) ? { status: "not_cancellable", reason: "too_late" } : undefined;
}

/** One call at a time for the same arguments: a repeat made meanwhile shares its answer. */
export const cancelIntent = (flow: IntentFlow, input: CancelInput): Promise<CancelResult> =>
  once([flow.product, "cancel", input.quoteId, input.txHash, input.cancelTxHash], () => cancelOnce(flow, input));

async function cancelOnce(flow: IntentFlow, input: CancelInput): Promise<CancelResult> {
  const { quoteId } = input;
  const found = await intentRecord(flow.records, quoteId);
  if (!found) {
    const cancelTxHash = input.cancelTxHash?.trim();
    return { txHash: input.txHash.trim(), quoteId, status: "not_found", ...(cancelTxHash && { cancelTxHash }) };
  }
  const source = sourceOf(found);
  const txHash = sourceTxHash(source, input.txHash, flow.product);
  const named = input.cancelTxHash && sourceTxHash(source, input.cancelTxHash, flow.product, "cancelTxHash");
  // The intent's own transaction passes every check a cancel gets on a spoke: it too sent a message to the hub.
  if (named === txHash) throw wrongCancel(NOUN[flow.product], source.chain.name, "swap_tx");
  const base = {
    txHash,
    quoteId,
    chain: source.chain,
    intentHash: intentHash(found.intent),
    ...(found.operation && { operation: found.operation }),
  };
  // Nothing is built, kept or relayed for one its flow serves no cancel for, named hash or not: it is followed instead.
  if (flow.cancelRefusal?.(source, found)) return { ...base, status: "not_cancellable", reason: "not_served" };
  // Kept before anything is read that can fail: the wallet sent it, and a call without its hash must find it. The
  // first one kept stands, unless a transaction moves it (`takeCancel`).
  const record = named ? await flow.records.cancelSent(found, named) : found;
  const keptNow = named !== undefined && found.cancelTxHash === undefined && record.cancelTxHash === named;
  try {
    return { ...base, ...(await cancelState(flow, record, source, txHash, named, keptNow)) };
  } catch (error) {
    const late = error instanceof ActionError && error.retryable ? bounded(record, Date.now()) : undefined;
    if (late) return { ...base, ...late };
    throw error;
  }
}

async function cancelState(
  flow: IntentFlow,
  found: IntentRecord,
  source: Source,
  txHash: string,
  named: string | undefined,
  keptNow: boolean,
): Promise<CancelState> {
  // Only a row shown to be this quote's transaction says anything of it.
  const row = await intentRow(flow, { record: found, source, txHash }).catch(async error => {
    // The hash names another intent, or none: a cancel kept with it in this call isn't this quote's either.
    // The refusal says more than a drop that failed would, and a cancel kept that isn't this intent's is dropped once
    // looked at (`takeCancel`).
    const wrong = error instanceof ActionError && error.code === "INVALID_TX_HASH";
    if (wrong && keptNow && named) await flow.records.cancelDropped(found, named).catch(() => undefined);
    throw error;
  });
  const now = Date.now();
  const relayedForRefund = found.refundRelayedTx === txHash;
  // A cancel the wallet sent; the swap's own end comes first.
  const sent = found.cancelTxHash;
  if (sent) {
    const end = ended(row, relayedForRefund);
    if (end) return end.status === "cancelled" ? { ...end, cancelTxHash: sent } : end;
    const record = found.cancelTakenAt === undefined ? await takeCancel(flow, found, source, named) : found;
    return waitedFor(record, record.cancelTxHash ?? sent, now);
  }
  // The swap's own end first. Past the time a swap is followed, a cancel taken now would outlive the quote it is kept
  // on, whatever its row still waits for (not on the hub yet, say).
  const why = whyNotCancellable(row, relayedForRefund);
  const over = why === "solved" || why === "cancelled" || why === "refunding";
  const reason = over ? why : now >= followedUntil(found) ? "too_late" : why;
  if (reason) return { status: "not_cancellable", reason };
  // The intent is the quote's, so its cancel would undo whichever deposit created it: only this one's is cancelled.
  if (!row || !(await intentOnHub(found, row))) {
    await stuck(flow.product, { record: found, source, txHash }, "held_on_hub");
    throw new ActionError(
      REJECTED[flow.product],
      `This transaction didn't open the ${NOUN[flow.product]}'s intent on the SODAX hub, so a cancel can't get its funds back.`,
      { explain: "Its funds wait on the SODAX hub; SODAX's operators were alerted to recover them." },
    );
  }
  const step = await flow.cancelStep(source, found).catch(error => {
    throw afterSend(error, flow.product);
  });
  return { status: "ready", steps: [step] };
}
