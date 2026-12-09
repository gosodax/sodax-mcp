/**
 * How the submit_and_track tools (swap, bridge, leverage) follow a sent transaction: the backend's row
 * if it has one, else one submit with the data kept at prepare, then the row again on each later call. The record
 * says whose it is and the row says where it is; this server reads the source chain only to tell whether an EVM or a
 * Solana transaction is the record's own (`sentTx.ts`), and remembers nothing between calls but when it first looked.
 *
 * The backend keys a row on its transaction alone, so nothing a row says is taken as a record's before the
 * transaction is shown to be that record's (`shown`): every read of a row goes through here (`ownRow`). Only an EVM
 * chain and Solana are read for that (`readsSent`): elsewhere the row's own intent is all there is, and a row without
 * one passes.
 *
 * Submitting is the backend's to dedupe: it keeps one row per transaction, so a repeat is harmless.
 */

import { callerKeyHash } from "../requestContext.js";
import { readWhileWaiting } from "../trackWait.js";
import { TtlCache } from "../ttlCache.js";
import { alertOperator } from "./alerts.js";
import { ActionError, ID_FIELD, NOUN, type Product, SERVICE } from "./errors.js";
import { type Records, type StoredRecord, waitedUntil } from "./recordStore.js";
import { ask } from "./recovery.js";
import { type Mark, checkSent } from "./sentTx.js";
import type { Source } from "./sources/types.js";
import { type FollowState, RETRY_AFTER_SEC, isWaiting } from "./states.js";

/** A transaction named with the record it was prepared under, on that record's source chain. */
export interface Sent<T extends StoredRecord> {
  record: T;
  source: Source;
  txHash: string;
}

/** What differs between a swap, a vault swap and a bridge. */
export interface Followed<T extends StoredRecord, Row> {
  product: Product;
  records: Records<T>;
  /** The backend's row for the transaction, or `null` while it has none. */
  status(sent: Sent<T>): Promise<Row | null>;
  submit(sent: Sent<T>): Promise<void>;
  /** A way on after submit-tx refused the transaction for good, if the product has one. */
  refused?(sent: Sent<T>, now: number): Promise<FollowState | undefined>;
  /** What this record's own transaction carries, on a chain it is read on (`checkSent`). */
  mark(sent: Sent<T>): Mark;
  /** Whether the row is this record's, where the row itself says: the service keys a row on its transaction alone. */
  belongs?(sent: Sent<T>, row: Row): boolean | undefined;
  /** The state the row says; it may ask the service one thing more (a filled swap's arrival). */
  toState(sent: Sent<T>, row: Row, now: number): FollowState | Promise<FollowState>;
  /**
   * The state of a transaction that ran where it was sent, once shown to be the record's own: one with no row of its
   * own to wait for (a money market action from Sonic, which hands only a payout to another chain on to the relay).
   * `undefined`: submit it.
   */
  ran?(sent: Sent<T>, now: number): Promise<FollowState | undefined>;
  /** Epoch ms past which one still waiting is a person's to look at. */
  waitUntil(record: T, trackedSince: number): number;
}

// How long an EVM transaction its node doesn't know is waited for before the hash is asked again: a wallet that
// broadcast it is seen within seconds, and a batch id or a mistyped hash never is.
const UNSEEN_MS = 2 * 60 * 1000;
// A submit is repeated at most this often per transaction while the backend's row isn't readable yet: submit-tx is
// rate-limited per caller. Only a saving: the backend dedupes a repeat.
const submitted = new TtlCache(60 * 1000, 10_000);

// When this server first found a transaction unknown to its node. Kept here, not on the record: it is a fact of the
// hash the caller gave, which may be a wrong one, and losing it at a restart only waits two minutes more.
const unseenSince = new TtlCache(60 * 60 * 1000, 10_000);
// One check per caller, record and transaction at a time: submit-tx is rate-limited per caller.
const inFlight = new Map<string, Promise<unknown>>();

/** Test only. */
export function clearSubmitMemo(): void {
  submitted.clear();
  unseenSince.clear();
  verified.clear();
}

/**
 * Whether a transaction its node doesn't know is still worth waiting for: for `UNSEEN_MS` from the first time this
 * server found it unknown. Past that the hash is most likely wrong, and is asked for again.
 */
export function stillAwaited(source: Source, txHash: string, now: number): boolean {
  const key = `${callerKeyHash()}:${source.chain.key}:${txHash}`;
  const first = unseenSince.get<number>(key) ?? now;
  unseenSince.set(key, first);
  return now - first < UNSEEN_MS;
}

/** `run`, shared by the calls that ask for the same `key` while it runs. */
export function once<T>(key: unknown[], run: () => Promise<T>): Promise<T> {
  const id = JSON.stringify([callerKeyHash(), ...key]);
  let pending = inFlight.get(id) as Promise<T> | undefined;
  if (!pending) {
    pending = run().finally(() => inFlight.delete(id));
    inFlight.set(id, pending);
  }
  return pending;
}

/** A track read, repeated every few seconds while what it follows waits and hasn't moved on (`readWhileWaiting`). */
export function followWaiting<T extends FollowState>(read: () => Promise<T>): Promise<T> {
  return readWhileWaiting(
    read,
    state => isWaiting(state),
    state => `${state.status}:${"stage" in state ? state.stage : "reason" in state ? state.reason : ""}`,
  );
}

/**
 * A failure that calling again won't fix. A key refusal (401/403) is of the request, not of the transaction, so it
 * isn't one.
 */
const isRefusal = (error: unknown): error is ActionError =>
  error instanceof ActionError && !error.retryable && error.code !== "API_KEY_REQUIRED";

/** Past a send, never "get a new key": only the key that prepared the record can track it. */
export function afterSend(error: unknown, product: Product): unknown {
  if (!(error instanceof ActionError) || error.code !== "API_KEY_REQUIRED") return error;
  return new ActionError(
    "UPSTREAM_UNAVAILABLE",
    `The ${SERVICE[product]} service refused this server's request for now.`,
    {
      details: { retryAfterSec: 60 },
    },
  );
}

/**
 * A transaction that can't be the one to submit: the right hash is asked for. That nothing is to be sent again is the
 * decision's to say, which knows a send came before (`errorDecision`).
 */
function wrongTx(of: Product, source: Source, reason: "reverted" | "no_log" | "unseen" | "other"): ActionError {
  const product = NOUN[of];
  const chain = source.chain.name;
  // An approve and a batch are an EVM wallet's.
  const evm = source.adapter.family === "EVM";
  const which = evm
    ? `It is the hash of the ${product} transaction the wallet sent on ${chain}: not the approve's, and from a batch, the transaction hash wallet_getCallsStatus reports, not the batch id.`
    : `It is the hash of the ${product} transaction the wallet sent on ${chain}, as the wallet shows it.`;
  const id = ID_FIELD[of];
  const [message, explain] = {
    reverted: [
      `That transaction failed on ${chain}.`,
      `A transaction that failed moved nothing: the wallet may show another for this ${product} (a retry${evm ? `, or the ${product} step after an approve` : ""}). Only if it shows none may the user prepare a new ${product}. ${which}`,
    ],
    no_log: [
      `That transaction on ${chain} isn't a SODAX ${product}.`,
      `${evm ? "It succeeded but sent" : "It sent"} nothing to SODAX. ${which}`,
    ],
    unseen: [
      `${chain}'s node doesn't have that transaction.`,
      `It may not be a transaction hash on ${chain}. ${which}`,
    ],
    other: [
      `That transaction on ${chain} is another ${product}'s, not this ${id}'s.`,
      `Either the hash or the ${id} is of another ${product}. ${which}`,
    ],
  }[reason];
  return new ActionError("INVALID_TX_HASH", message, {
    explain,
    details: { field: "txHash", reason },
    // Another's transaction: either argument may be the wrong one, so both are asked for (as the cancel does).
    recovery: reason === "other" ? ask("txHash", id) : ask("txHash"),
    ...(reason === "reverted" && { nothingSent: true }),
  });
}

// Transactions read on their chain as their record's own: not read again for an hour.
const verified = new TtlCache(60 * 60 * 1000, 10_000);

const STALLED: FollowState = { status: "needs_support", reason: "stalled", alerted: false };
const NOT_MINED: FollowState = { status: "pending", reason: "not_mined", retryAfterSec: RETRY_AFTER_SEC };

const memoOf = ({ record, source, txHash }: Sent<StoredRecord>) =>
  `${callerKeyHash()}:${record.id}:${source.chain.key}:${txHash}`;

/** The backend's row for the transaction, or `null` while it has none. */
const rowFor = <T extends StoredRecord, Row>(of: Followed<T, Row>, sent: Sent<T>): Promise<Row | null> =>
  of.status(sent).catch(error => {
    throw afterSend(error, of.product);
  });

/**
 * Whether the transaction is shown to be this record's own: by the row where it says, else by the transaction itself
 * on its chain, read once. `not_mined` or `unseen` while its chain can't show it yet. One that can't be this record's
 * is refused, and a chain that can't be read throws, to be retried: a row isn't this record's for lack of a read that
 * says otherwise.
 */
async function shown<T extends StoredRecord, Row>(
  of: Followed<T, Row>,
  sent: Sent<T>,
  row: Row | null,
  memo: string,
): Promise<"ok" | "not_mined" | "unseen"> {
  const { source, txHash } = sent;
  const belongs = row === null ? undefined : of.belongs?.(sent, row);
  if (belongs === false) throw wrongTx(of.product, source, "other");
  if (belongs === true || verified.get<true>(memo)) return "ok";
  const onChain = await checkSent(source, txHash, of.product, of.mark(sent));
  if (onChain === "ok") verified.set(memo, true);
  if (onChain === "ok" || onChain === "not_mined" || onChain === "unseen") return onChain;
  throw wrongTx(of.product, source, onChain);
}

/**
 * The backend's row for a sent transaction once the transaction is shown to be the record's, for a reader with no use
 * for anything else: `null` while the backend has none. While its chain doesn't show it yet, that is retried.
 */
export async function ownRow<T extends StoredRecord, Row>(of: Followed<T, Row>, sent: Sent<T>): Promise<Row | null> {
  const row = await rowFor(of, sent);
  if (row === null || (await shown(of, sent, row, memoOf(sent))) === "ok") return row;
  throw new ActionError("CHAIN_UNAVAILABLE", `${sent.source.chain.name}'s node doesn't show that transaction yet.`);
}

export async function follow<T extends StoredRecord, Row>(of: Followed<T, Row>, sent: Sent<T>): Promise<FollowState> {
  const since = await of.records.trackedSince(sent.record);
  const until = waitedUntil(of.waitUntil(sent.record, since), sent.record);
  try {
    return await read(of, sent, until);
  } catch (error) {
    // Past the wait, a failure that would be retried goes to a person, as a state still waiting would.
    if (error instanceof ActionError && error.retryable && Date.now() >= until) return STALLED;
    throw error;
  }
}

async function read<T extends StoredRecord, Row>(
  of: Followed<T, Row>,
  sent: Sent<T>,
  until: number,
): Promise<FollowState> {
  const { record, source, txHash } = sent;
  const { product } = of;
  const row = await rowFor(of, sent);
  const now = Date.now();
  const bounded = (state: FollowState): FollowState =>
    // A cancel on its way is bounded by its own wait (the product's `toState`), not by the swap's.
    isWaiting(state) && !("stage" in state && state.stage === "cancelling") && now >= until ? STALLED : state;
  const memo = memoOf(sent);
  const queued: FollowState = { status: "pending", reason: "submitted", retryAfterSec: RETRY_AFTER_SEC };
  if (!row && submitted.get<true>(memo)) return bounded(queued);

  const onChain = await shown(of, sent, row, memo);
  // A transaction the backend has a row for is real: its node not showing it yet only waits.
  if (row) return bounded(onChain === "ok" ? await of.toState(sent, row, now) : NOT_MINED);
  if (onChain === "not_mined") return bounded(NOT_MINED);
  if (onChain === "unseen") {
    // Waited for by its own clock: past it the hash is most likely wrong.
    if (stillAwaited(source, txHash, now)) return NOT_MINED;
    throw wrongTx(product, source, "unseen");
  }
  const ran = await of.ran?.(sent, now);
  if (ran) return bounded(ran);

  try {
    await of.submit(sent);
  } catch (error) {
    if (!isRefusal(error)) throw afterSend(error, product);
    // Submitted before with other data: the backend holds it already, so there is nothing to relay for a refund.
    const differently = error.details?.reason === "submitted_differently";
    const way = differently ? undefined : await of.refused?.(sent, now);
    if (way) return way;
    const alerted = await alertOperator("submit_refused", {
      product,
      chainKey: source.chain.key,
      txHash,
      id: record.id,
      reason: differently ? "submitted with other data" : undefined,
    });
    return { status: "needs_support", reason: differently ? "submitted_differently" : "submit_refused", alerted };
  }
  submitted.set(memo, true);
  return queued;
}
