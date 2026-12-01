/**
 * `sodax_swap_cancel`, in two calls. The first returns the unsigned cancel for the user's wallet, built from the
 * quote's own intent and checked before anyone signs it (the source adapter's `cancelStep`). The second, with the
 * sent cancel's hash, hands it to the relay where the source needs one, then reports what the swap service says of
 * the swap. A cancel is taken once per quote: after it, no other is offered.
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

/** What the swap service says of a swap whose cancel was sent: the row's own end first, as track reads it. */
function afterCancel(record: SwapRecord, row: SubmitTxStatus | null, now: number): CancelState {
  const cancelTxHash = record.cancelTxHash as string;
  const ended = whyNotCancellable(row);
  if (ended === "cancelled") return { status: "cancelled", cancelTxHash };
  if (ended === "solved" || ended === "refunding") return { status: "not_cancellable", reason: ended };
  return cancelWaited(record, now)
    ? { status: "cancelling", cancelTxHash, retryAfterSec: RETRY_AFTER_SEC }
    : { status: "cancel_unconfirmed", cancelTxHash };
}

/**
 * Takes the cancel the user's wallet sent: relayed where the source needs it, then kept on the record, once. One not
 * mined yet is `waiting`: nothing is kept until it ran, so a hash that never lands doesn't stand in the way of another.
 */
async function takeCancel(record: SwapRecord, source: Source, cancelTxHash: string): Promise<SwapRecord | "waiting"> {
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
  if (sent === "not_mined") return "waiting";
  // A hash its node doesn't know is waited for as a swap's is, then asked for again: it may never have been sent.
  if (sent === "unseen") {
    if (stillAwaited(source, cancelTxHash, Date.now())) return "waiting";
    throw wrongCancel(source.chain.name, "unseen");
  }
  if (sent !== "ok") throw wrongCancel(source.chain.name, sent === "other" ? "no_log" : sent);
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
  return swapRecords.cancelSent(record, cancelTxHash);
}

export async function cancelSwap(input: CancelInput): Promise<CancelResult> {
  const { quoteId } = input;
  const found = await swapRecord(quoteId);
  if (!found) return { txHash: input.txHash.trim(), quoteId, status: "not_found" };
  const source = sourceOf(found);
  const txHash = sourceTxHash(source, input.txHash, "swap");
  const base = { txHash, quoteId, chain: source.chain, intentHash: intentHash(found.intent) };
  // Past the swap's send, a key refusal is retried: only this key can use the quote.
  const row = await getSubmitTxStatus(txHash, source.chain.key).catch(error => {
    throw afterSend(error, "swap");
  });
  if (row && rowIsOf(found, row) === false) throw otherSwap(source.chain.name);
  let record = found;
  if (input.cancelTxHash && !found.cancelTxHash) {
    const cancelTxHash = sourceTxHash(source, input.cancelTxHash, "swap", "cancelTxHash");
    // The swap's own transaction passes every check a cancel gets on a spoke: it too sent a message to the hub.
    if (cancelTxHash === txHash) throw wrongCancel(source.chain.name, "swap_tx");
    const taken = await takeCancel(found, source, cancelTxHash);
    if (taken === "waiting") return { ...base, status: "cancelling", cancelTxHash, retryAfterSec: RETRY_AFTER_SEC };
    record = taken;
  }
  if (record.cancelTxHash) return { ...base, ...afterCancel(record, row, Date.now()) };
  // Past the time a swap is followed, a cancel taken now would outlive the quote it is kept on.
  const reason = whyNotCancellable(row) ?? (Date.now() >= followedUntil(record) ? "too_late" : undefined);
  if (reason) return { ...base, status: "not_cancellable", reason };
  const step = await source.adapter.cancelStep(source, record.intent).catch(error => {
    throw afterSend(error, "swap");
  });
  return { ...base, status: "ready", steps: [step] };
}
