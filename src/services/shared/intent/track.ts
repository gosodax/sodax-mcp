/**
 * `sodax_swap_submit_and_track` and `sodax_leverage_submit_and_track`: where a sent intent is, from the swap service's
 * own record of it. The first call submits the transaction with the intent and relay data kept at prepare; every call
 * reports the service's status (`follow.ts`). Never blocks for long, and a repeat never does harm.
 */

import { logger } from "../../logger.js";
import { intentChainId, intentHash } from "../../sodax.js";
import type { ChainInfo } from "../../sodaxApi.js";
import { sourceTxHash } from "../chain.js";
import { ActionError } from "../errors.js";
import { type Followed, type Sent, afterSend, follow, followWaiting, once, ownRow, stuck } from "../follow.js";
import { createdIntentIn } from "../hubTx.js";
import { toChain } from "../resolver.js";
import type { Source } from "../sources/types.js";
import { type FollowState, RETRY_AFTER_SEC, executedOnSend } from "../states.js";
import { getSolvedPacket, getSubmitTxStatus, relaySpokeTx, submitTx } from "./api.js";
import type { IntentFlow } from "./flow.js";
import { type IntentRecord, relayIdOf, sourceOf } from "./records.js";
import { deadlineMs, followedUntil, intentState, rowIsOf } from "./state.js";
import type { SubmitTxStatus } from "./types.js";

export interface IntentRef {
  txHash: string;
  quoteId: string;
  chain?: ChainInfo;
  intentHash?: string;
  /** The least the recipient gets, from the quote. */
  minimumReceived?: IntentRecord["minimumReceived"];
  /** Where the intent delivers, from the quote. */
  toChain?: ChainInfo;
  /** A vault deposit or withdraw, from the quote; a swap has none. */
  operation?: IntentRecord["operation"];
  /** Set, to false, when its cancel isn't served here: an unfilled one is left to its refund. */
  cancellable?: false;
}

export type TrackResult = IntentRef & FollowState;

export type TrackInput = { txHash: string; quoteId: string };

/**
 * Hands a mined spoke transaction to the relay past its send, with the data a chain that commits only its hash can't
 * give the relay itself (Solana). A failure that may pass throws, a key refusal too (`afterSend`); a refusal is false.
 */
export const relaySent = (
  flow: IntentFlow,
  { record, source, txHash }: Sent<IntentRecord>,
  data: { address: string; payload: string },
): Promise<boolean> =>
  relaySpokeTx(flow.base, relayIdOf(record), txHash, source.adapter.commitsHash ? data : undefined).catch(error => {
    const failure = afterSend(error, flow.product);
    if (failure instanceof ActionError && failure.retryable) throw failure;
    return false;
  });

/**
 * Past its deadline a transaction the swap service refused is relayed to the hub all the same: the intent that creates
 * there is expired, so the service refunds it. From the hub the intent exists already and is refunded without a relay.
 * Before the deadline a refusal is of the intent itself, and no relay would help. A vault withdraw's message is
 * relayed the same way though nothing left the wallet: unrelayed, it stays one anyone can relay later. Relayed once, it
 * isn't again. One transaction per quote is relayed: another sent under it (the step signed twice) is a person's, with
 * the operator alerted.
 */
async function refundExpired(
  flow: IntentFlow,
  { record, source, txHash }: Sent<IntentRecord>,
  now: number,
): Promise<FollowState | undefined> {
  if (now < deadlineMs(record)) return undefined;
  if (source.kind === "hub" || record.refundRelayedTx === txHash) return { status: "failed", funds: "returning" };
  if (record.refundRelayedTx !== undefined) return undefined;
  // A refusal of the relay is the operator's, with the alert submit-tx's refusal raises.
  if (!(await relaySent(flow, { record, source, txHash }, record.relayData))) return undefined;
  logger.info(
    { ...logFields(record, source), "tx.hash": txHash },
    "Relayed an expired intent's transaction for refund",
  );
  // Another deposit tracked at the same time may have been recorded first: this one is then a person's too.
  if ((await flow.records.refundRelayed(record, txHash)).refundRelayedTx !== txHash) return undefined;
  return { status: "failed", funds: "returning" };
}

/** A record's log fields: a vault deposit or withdraw is the swap service's too, told apart by its operation. */
const logFields = (record: IntentRecord, source: Source) => ({
  "chain.key": source.chain.key,
  "quote.id": record.id,
  ...(record.operation && { "intent.operation": record.operation }),
});

/**
 * What a record's own transaction carries, on a chain it is read on: its relay payload from a spoke (on Solana its
 * keccak), its intent's hash on the hub, where the transaction creates the intent itself.
 */
export const intentMark = (record: IntentRecord, source: Source) =>
  source.kind === "spoke" ? record.relayData.payload : intentHash(record.intent);

/**
 * Whether the hub transaction the row names created this quote's intent. A row says only that the relay ran it: a
 * second deposit under the quote (whose intent the first one created), or one the hub wallet couldn't run, leaves its
 * funds in the user's hub wallet, where cancelling the intent would undo the other deposit's intent and recover nothing.
 */
export async function intentOnHub(record: IntentRecord, row: SubmitTxStatus): Promise<boolean> {
  const hubTx = row.result?.dstIntentTxHash;
  return hubTx !== undefined && createdIntentIn(hubTx, intentHash(record.intent));
}

// Unfilled past its deadline, or uncancellable: refunded on its own, waited for as a step until the intent's wait ends.
const REFUND_WAIT: FollowState = { status: "in_progress", stage: "refunding", retryAfterSec: RETRY_AFTER_SEC };

const followed = (flow: IntentFlow): Followed<IntentRecord, SubmitTxStatus> => ({
  product: flow.product,
  records: flow.records,
  status: ({ source, txHash }) => getSubmitTxStatus(flow.base, txHash, source.chain.key),
  async submit({ record, source, txHash }) {
    await submitTx(flow.base, {
      txHash,
      srcChainKey: source.chain.key,
      walletAddress: record.srcAddress,
      intent: record.intent,
      relayData: record.relayData.payload,
      ...(record.operation && { operation: record.operation }),
    });
    logger.info({ ...logFields(record, source), "tx.hash": txHash }, "Submitted a swap deposit");
  },
  refused: (sent, now) => refundExpired(flow, sent, now),
  mark: ({ record, source }) => intentMark(record, source),
  belongs: ({ record }, row) => rowIsOf(record, row),
  async toState(sent, row, now) {
    const state = intentState(sent.record, row);
    // A kept cancel that hasn't landed by the deadline leaves the intent to its refund.
    if (state.status === "in_progress" && state.stage === "cancelling") {
      return now < deadlineMs(sent.record) ? state : REFUND_WAIT;
    }
    if (state.status !== "failed" || state.funds !== "cancel_to_recover") return arrival(flow, sent.record, state, now);
    // Its funds come back through the intent only if this transaction created it.
    if (!(await intentOnHub(sent.record, row))) return stuck(flow.product, sent, "held_on_hub");
    // A cancel is offered only while it can serve; else the refund is followed, to its stall alert.
    const cancellable = !flow.cancelRefusal?.(sent.source, sent.record);
    return cancellable && now < deadlineMs(sent.record) ? state : REFUND_WAIT;
  },
  waitUntil: followedUntil,
});

/**
 * A filled intent to another chain than the hub: whether the relay has delivered it there, asked of the swap service.
 * Anything but a delivered packet to that chain leaves it on its way, to be asked again while the intent is followed.
 * Where a delivered packet only says the relay sent the transaction, there is nothing to ask.
 */
async function arrival(flow: IntentFlow, record: IntentRecord, state: FollowState, now: number): Promise<FollowState> {
  if (state.status !== "delivered" || state.arrival === "confirmed" || !state.fillTxHash) return state;
  if (executedOnSend(record.dstChainKey)) return state;
  const packet = await getSolvedPacket(flow.base, state.fillTxHash, record.dstChainKey).catch((error: unknown) =>
    // A refusal won't change on asking again: the recipient's balance says whether it arrived.
    error instanceof ActionError && error.code === "SWAP_REJECTED" ? ("refused" as const) : undefined,
  );
  if (packet && packet !== "refused" && String(packet.dstChainId) === intentChainId(record.dstChainKey)) {
    return { ...state, arrival: "confirmed", dstTxHash: packet.dstTxHash };
  }
  return packet !== "refused" && now < followedUntil(record) ? { ...state, retryAfterSec: RETRY_AFTER_SEC } : state;
}

/** The swap service's row for an intent's transaction, once it is shown to be the quote's (`ownRow`). */
export const intentRow = (flow: IntentFlow, sent: Sent<IntentRecord>): Promise<SubmitTxStatus | null> =>
  ownRow(followed(flow), sent);

/** `trackIntent`, repeated every few seconds while the intent waits. */
export const trackIntentWaiting = (flow: IntentFlow, input: TrackInput): Promise<TrackResult> =>
  followWaiting(() => trackIntent(flow, input));

export async function trackIntent(flow: IntentFlow, { txHash: named, quoteId }: TrackInput): Promise<TrackResult> {
  const record = await flow.records.own(quoteId);
  if (!record) return { txHash: named.trim(), quoteId, status: "not_found" };
  const source = sourceOf(record);
  const txHash = sourceTxHash(source, named, flow.product);
  const base: IntentRef = {
    txHash,
    quoteId,
    chain: source.chain,
    intentHash: intentHash(record.intent),
    minimumReceived: record.minimumReceived,
    toChain: toChain(record.dstChainKey),
    ...(record.operation && { operation: record.operation }),
    ...(flow.cancelRefusal?.(source, record) && { cancellable: false as const }),
  };
  const state = await once([quoteId, txHash], () => follow(followed(flow), { record, source, txHash }));
  return { ...base, ...state };
}
