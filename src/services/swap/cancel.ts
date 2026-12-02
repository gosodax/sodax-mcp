/**
 * `sodax_swap_cancel`, in two calls. The first returns the unsigned cancel for the user's wallet, built from the
 * quote's own intent and checked before anyone signs it (the source adapter's `cancelStep`). The second, with the
 * sent cancel's hash, keeps it on the quote, hands it to the relay where the source needs one, then reports what the
 * swap service says of the swap. One cancel per quote: once one is kept, no other is offered.
 */

import { sourceTxHash } from "../shared/chain.js";
import { ActionError } from "../shared/errors.js";
import { afterSend, stillAwaited } from "../shared/follow.js";
import { checkSent } from "../shared/sentTx.js";
import type { CancelStep, Source } from "../shared/sources/types.js";
import { RETRY_AFTER_SEC } from "../shared/states.js";
import { cancelPayload, intentHash } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { type SwapRecord, sourceOf, swapRecord, swapRecords } from "./records.js";
import { type NotCancellable, cancelWaited, followedUntil, rowIsOf, whyNotCancellable } from "./status.js";
import { type SubmitTxStatus, getSubmitTxStatus, relaySpokeTx } from "./swapsApi.js";

export type CancelState =
  /** No quote for that id here: it expired, or this server restarted. */
  | { status: "not_found" }
  | { status: "not_cancellable"; reason: NotCancellable }
  | { status: "ready"; steps: [CancelStep] }
  /** The sent cancel is with the relay or the hub; the swap service doesn't show the swap cancelled yet. */
  | { status: "cancelling"; cancelTxHash: string; retryAfterSec: number }
  | { status: "cancelled"; cancelTxHash?: string }
  /** Sent long enough ago to have shown: a person looks. No other cancel is built. */
  | { status: "cancel_unconfirmed"; cancelTxHash: string };

export type CancelResult = { txHash: string; quoteId: string; chain?: ChainInfo; intentHash?: string } & CancelState;

export type CancelInput = { txHash: string; quoteId: string; cancelTxHash?: string };

/** A sent cancel that isn't one the relay or the hub would act on: the right hash is asked for. */
function wrongCancel(chain: string, reason: "reverted" | "no_log" | "unseen" | "swap_tx"): ActionError {
  const [message, nextStep] = {
    reverted: [
      `That cancel failed on ${chain}.`,
      "Nothing was cancelled, only gas was spent: call sodax_swap_cancel again without cancelTxHash for a new cancel to send.",
    ],
    no_log: [
      `That transaction on ${chain} isn't this swap's cancel.`,
      "Ask the user for the hash of the cancel transaction their wallet sent, and call again with it as cancelTxHash.",
    ],
    unseen: [
      `${chain}'s node doesn't have that cancel transaction.`,
      "Check that it is the cancel's transaction hash: ask the user for the hash of the cancel their wallet sent, and call again with it as cancelTxHash. If the wallet shows it was never sent, call sodax_swap_cancel again without cancelTxHash for a cancel to send.",
    ],
    swap_tx: [
      "That is the swap's own transaction, not its cancel.",
      "Ask the user for the hash of the cancel transaction their wallet sent, and call again with it as cancelTxHash.",
    ],
  }[reason];
  return new ActionError("INVALID_TX_HASH", message, { nextStep, details: { field: "cancelTxHash", reason } });
}

/** A row the swap service followed for another intent: this quote's swap is another transaction. */
const otherSwap = (chain: string) =>
  new ActionError("INVALID_TX_HASH", `That transaction on ${chain} is another swap's, not this quoteId's.`, {
    nextStep:
      "Either the hash or the quoteId is of another swap: ask the user for the hash of the swap they want cancelled and the quoteId it was prepared under, and call again with both.",
    details: { field: "txHash", reason: "other" },
  });

/** The swap's own end, whatever cancel was sent: filled, cancelled, or being refunded. */
function ended(row: SubmitTxStatus | null): CancelState | undefined {
  const reason = whyNotCancellable(row);
  if (reason === "cancelled") return { status: "cancelled" };
  if (reason === "solved" || reason === "refunding") return { status: "not_cancellable", reason };
  return undefined;
}

/** A sent cancel still on its way, waited for from when it was first named: past that a person looks. */
const waitedFor = (record: SwapRecord, cancelTxHash: string, now: number): CancelState =>
  cancelWaited(record, now)
    ? { status: "cancelling", cancelTxHash, retryAfterSec: RETRY_AFTER_SEC }
    : { status: "cancel_unconfirmed", cancelTxHash };

/**
 * Takes the cancel the user's wallet sent. It is kept on the record as soon as it is named, mined or not, so a later
 * call without its hash finds it and no other cancel is built; it is taken once it ran and, from a spoke, the relay
 * has it. One its own transaction shows isn't this swap's cancel (reverted, another transaction, or unknown to its
 * node for two minutes) is dropped, and the right hash asked for.
 */
async function takeCancel(record: SwapRecord, source: Source, cancelTxHash: string, now: number): Promise<SwapRecord> {
  const payload = cancelPayload(record.intent);
  if (!payload)
    throw new ActionError("INTERNAL", "Couldn't work out the cancel this swap needs.", { retryable: false });
  // This intent's cancel: its call in the spoke's message, its hash in the hub's log.
  const sent = await checkSent(
    source,
    cancelTxHash,
    "cancel",
    source.kind === "spoke" ? payload : intentHash(record.intent),
  );
  // A hash its node doesn't know is waited for as a swap's is, then asked for again: it may never have been sent.
  if (
    sent === "reverted" ||
    sent === "no_log" ||
    sent === "other" ||
    (sent === "unseen" && !stillAwaited(source, cancelTxHash, now))
  ) {
    if (record.cancelTxHash === cancelTxHash) await swapRecords.cancelDropped(record, cancelTxHash);
    throw wrongCancel(source.chain.name, sent === "other" ? "no_log" : sent);
  }
  const kept = await swapRecords.cancelSent(record, cancelTxHash);
  // Another cancel was kept first, or this one hasn't run yet: the next call looks again.
  if (sent !== "ok" || kept.cancelTxHash !== cancelTxHash) return kept;
  // On the hub the cancel ran where the intent is; from a spoke the relay carries it there.
  if (source.kind === "spoke") {
    const data = source.adapter.commitsHash ? { address: record.intent.creator, payload } : undefined;
    const relayed = await relaySpokeTx(record.intent.srcChain, cancelTxHash, data).catch(error => {
      throw afterSend(error, "swap");
    });
    if (!relayed) {
      throw new ActionError("UPSTREAM_UNAVAILABLE", "The SODAX relay didn't take the cancel.");
    }
  }
  return swapRecords.cancelTaken(kept);
}

/** Past the swap's send, a failure that would be retried is retried only while its wait lasts: then a person looks. */
function bounded(record: SwapRecord, named: string | undefined, now: number): CancelState | undefined {
  const sent = record.cancelTxHash ?? named;
  if (sent)
    return record.cancelSentAt === undefined || cancelWaited(record, now) ? undefined : waitedFor(record, sent, now);
  return now >= followedUntil(record) ? { status: "not_cancellable", reason: "too_late" } : undefined;
}

export async function cancelSwap(input: CancelInput): Promise<CancelResult> {
  const { quoteId } = input;
  const found = await swapRecord(quoteId);
  if (!found) return { txHash: input.txHash.trim(), quoteId, status: "not_found" };
  const source = sourceOf(found);
  const txHash = sourceTxHash(source, input.txHash, "swap");
  const named = input.cancelTxHash && sourceTxHash(source, input.cancelTxHash, "swap", "cancelTxHash");
  // The swap's own transaction passes every check a cancel gets on a spoke: it too sent a message to the hub.
  if (named === txHash) throw wrongCancel(source.chain.name, "swap_tx");
  const base = { txHash, quoteId, chain: source.chain, intentHash: intentHash(found.intent) };
  try {
    return { ...base, ...(await cancelState(found, source, txHash, named)) };
  } catch (error) {
    const late = error instanceof ActionError && error.retryable ? bounded(found, named, Date.now()) : undefined;
    if (late) return { ...base, ...late };
    throw error;
  }
}

async function cancelState(
  found: SwapRecord,
  source: Source,
  txHash: string,
  named: string | undefined,
): Promise<CancelState> {
  // Past the swap's send, a key refusal is retried: only this key can use the quote.
  const row = await getSubmitTxStatus(txHash, source.chain.key).catch(error => {
    throw afterSend(error, "swap");
  });
  if (row && rowIsOf(found, row) === false) throw otherSwap(source.chain.name);
  const now = Date.now();
  // A cancel the wallet sent: the one kept, else the one named now. The swap's own end comes first.
  const sent = found.cancelTxHash ?? named;
  if (sent) {
    const end = ended(row);
    if (end) return end.status === "cancelled" ? { ...end, cancelTxHash: sent } : end;
    const record = found.cancelTakenAt === undefined ? await takeCancel(found, source, sent, now) : found;
    return waitedFor(record, record.cancelTxHash ?? sent, now);
  }
  // Past the time a swap is followed, a cancel taken now would outlive the quote it is kept on.
  const reason = whyNotCancellable(row) ?? (now >= followedUntil(found) ? "too_late" : undefined);
  if (reason) return { status: "not_cancellable", reason };
  const step = await source.adapter.cancelStep(source, found.intent).catch(error => {
    throw afterSend(error, "swap");
  });
  return { status: "ready", steps: [step] };
}
