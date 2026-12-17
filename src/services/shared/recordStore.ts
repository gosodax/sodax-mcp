/**
 * What a prepared swap or bridge leaves behind for its track and cancel calls: the data submit-tx needs, by id, kept
 * until it expires. In memory by default, where a restart loses it; in Redis when `REDIS_URL` is set.
 *
 * A record belongs to the API key that prepared it. It is written once and never edited, but for the facts it gains,
 * each set once: when it was first tracked, the cancel its user's wallet sent, and when that cancel was taken. A sent
 * cancel is cleared only when its own transaction shows it isn't one, so another can be built.
 */

import { randomUUID } from "node:crypto";
import { callerKeyHash } from "../requestContext.js";
import { ActionError, NOUN, type Product } from "./errors.js";

/**
 * A wait ends this long before its record does, so its last answer is a person's, never "not found" for a swap or
 * bridge still on its way: longer than a call's own wait plus the time to the next. Records are kept this much longer.
 */
export const LAST_ANSWER_MS = 2 * 60 * 1000;

/** Until when a sent swap, bridge or cancel is waited for: its own wait, ended before its record. */
export const waitedUntil = (wait: number, record: { expiresAt: number }) =>
  Math.min(wait, record.expiresAt - LAST_ANSWER_MS);

/** How long a build with no on-chain deadline (a bridge, a money market action) is offered for signing: its `expiresAt`. */
export const SIGN_WINDOW_MS = 5 * 60 * 1000;
export const SIGN_WINDOW_TEXT = `${SIGN_WINDOW_MS / 60_000} minutes`;
/** Such a build is still submitted this long past its `expiresAt`. */
export const SEND_GRACE_MS = 30 * 60 * 1000;
/** How long such a build is kept: one sent at the very end of its grace is still followed for its whole `waitMs`. */
export const keepMs = (waitMs: number) => SIGN_WINDOW_MS + SEND_GRACE_MS + waitMs + LAST_ANSWER_MS;

/** The most records a store keeps: past it a prepare is refused until one expires. Nothing is evicted. */
export const MAX_RECORDS = 10_000;

/** The facts a record gains after it was put: each set once. */
export interface RecordFacts {
  /** Epoch ms of the first track call that found its transaction real (not refused): its waits are bounded from here. */
  trackedSince?: number;
  /** The cancel its user's wallet sent, and when this server first heard of it: kept before it is mined. */
  cancelTxHash?: string;
  cancelSentAt?: number;
  /** When that cancel was found on chain and handed on (to the relay, from a spoke): it is only waited for since. */
  cancelTakenAt?: number;
  /**
   * The deposit that, refused by submit-tx past its deadline, was relayed to the hub for its refund: it isn't relayed
   * again, as a second relay of it may be refused. One per record: another deposit under it isn't this one.
   */
  refundRelayedTx?: string;
}

export interface StoredRecord extends RecordFacts {
  id: string;
  /** SHA-256 of the API key that prepared it: only that key can use it. */
  keyHash: string;
  /** Epoch ms: the record goes, and not before. */
  expiresAt: number;
}

/** A record's facts as the store keeps them: strings, one field each. */
export type FactFields = Partial<Record<keyof RecordFacts, string>>;

/**
 * Where records are kept. A method that weighs expiry takes the caller's clock. `put` stores one record unless the
 * store is full; `setOnce` sets each fact that isn't set yet and returns all of them as they stand; `unsetIf` clears
 * `facts` while `fact` still holds `value`, and `replaceIf` sets them, each in one step.
 */
export interface RecordBackend {
  readonly kind: "memory" | "redis";
  /** `max` is the cap to keep to: always `MAX_RECORDS` but in tests. */
  put(id: string, data: string, now: number, expiresAt: number, max: number): Promise<"stored" | "full">;
  get(id: string, now: number): Promise<{ data: string; facts: FactFields } | undefined>;
  setOnce(id: string, facts: FactFields, now: number, expiresAt: number): Promise<FactFields>;
  unsetIf(id: string, fact: keyof RecordFacts, value: string, facts: (keyof RecordFacts)[]): Promise<void>;
  replaceIf(id: string, fact: keyof RecordFacts, value: string, facts: FactFields, now: number): Promise<FactFields>;
  /** The records kept now, and when the last of them expires (epoch ms, 0 with none). */
  count(now: number): Promise<{ kept: number; until: number }>;
  /** `count` without a call, for the heartbeat: memory's now, Redis's as the last read found it. */
  countNow(now: number): { kept: number; until: number } | undefined;
  /** Test only. */
  clear(): Promise<void>;
  close(): Promise<void>;
}

export class MemoryRecordBackend implements RecordBackend {
  readonly kind = "memory";
  private readonly records = new Map<string, { data: string; facts: FactFields; expiresAt: number }>();

  async put(id: string, data: string, now: number, expiresAt: number, max: number): Promise<"stored" | "full"> {
    this.sweep(now);
    if (this.records.size >= max) return "full";
    this.records.set(id, { data, facts: {}, expiresAt });
    return "stored";
  }

  async get(id: string, now: number): Promise<{ data: string; facts: FactFields } | undefined> {
    const record = this.live(id, now);
    return record && { data: record.data, facts: { ...record.facts } };
  }

  async setOnce(id: string, facts: FactFields, now: number): Promise<FactFields> {
    const record = this.live(id, now);
    if (!record) return {};
    record.facts = { ...facts, ...record.facts };
    return { ...record.facts };
  }

  async unsetIf(id: string, fact: keyof RecordFacts, value: string, facts: (keyof RecordFacts)[]): Promise<void> {
    const record = this.records.get(id);
    if (record?.facts[fact] !== value) return;
    for (const name of facts) delete record.facts[name];
  }

  async replaceIf(
    id: string,
    fact: keyof RecordFacts,
    value: string,
    facts: FactFields,
    now: number,
  ): Promise<FactFields> {
    const record = this.live(id, now);
    if (!record) return {};
    if (record.facts[fact] === value) record.facts = { ...record.facts, ...facts };
    return { ...record.facts };
  }

  async count(now: number): Promise<{ kept: number; until: number }> {
    return this.countNow(now);
  }

  countNow(now: number): { kept: number; until: number } {
    this.sweep(now);
    let until = 0;
    for (const { expiresAt } of this.records.values()) until = Math.max(until, expiresAt);
    return { kept: this.records.size, until };
  }

  async clear(): Promise<void> {
    this.records.clear();
  }

  async close(): Promise<void> {}

  private live(id: string, now: number) {
    const record = this.records.get(id);
    return record && record.expiresAt > now ? record : undefined;
  }

  private sweep(now: number): void {
    for (const [id, { expiresAt }] of this.records) if (expiresAt <= now) this.records.delete(id);
  }
}

const FULL: Record<Product, string> = {
  swap: "This server holds too many prepared swaps right now.",
  bridge: "This server holds too many prepared bridges right now.",
  leverage: "This server holds too many prepared vault deposits and withdrawals right now.",
  moneyMarket: "This server holds too many prepared money market actions right now.",
};

/** Why a record another key prepared is refused, in its product's words. */
const OTHER_KEY: Record<Product, string> = {
  swap: "That quote was made with another SODAX API key.",
  bridge: "That bridge was prepared with another SODAX API key.",
  leverage: "That quote was made with another SODAX API key.",
  moneyMarket: "That money market action was prepared with another SODAX API key.",
};

/** Every fact, with how its stored text reads back: the one list both backends go by. */
const FACT_PARSERS = {
  trackedSince: Number,
  cancelTxHash: String,
  cancelSentAt: Number,
  cancelTakenAt: Number,
  refundRelayedTx: String,
} satisfies { [Fact in keyof RecordFacts]-?: (text: string) => RecordFacts[Fact] };
export const FACT_NAMES = Object.keys(FACT_PARSERS) as (keyof RecordFacts)[];
const CANCEL_FACTS: (keyof RecordFacts)[] = ["cancelTxHash", "cancelSentAt", "cancelTakenAt"];

const toFacts = (fields: FactFields): RecordFacts =>
  Object.fromEntries(
    FACT_NAMES.flatMap(fact => {
      const text = fields[fact];
      return text ? [[fact, FACT_PARSERS[fact](text)]] : [];
    }),
  );

/** One product's records: what its prepare, track and cancel call. */
export class Records<T extends StoredRecord> {
  private backend: RecordBackend = new MemoryRecordBackend();

  constructor(private readonly product: Product) {}

  /** Swaps the backend, at startup. */
  use(next: RecordBackend): void {
    this.backend = next;
  }

  get kind(): RecordBackend["kind"] {
    return this.backend.kind;
  }

  /** Refuses while the store is full, before a prepare makes any upstream call. */
  async checkRoom(): Promise<void> {
    const now = Date.now();
    const { kept, until } = await this.backend.count(now);
    if (kept >= MAX_RECORDS) throw this.full(now, until);
  }

  /** Keeps a record under a new id until `expiresAt`, for the caller's key. */
  async put(entry: Omit<T, keyof StoredRecord>, expiresAt: number): Promise<T> {
    const now = Date.now();
    const record = { ...entry, id: randomUUID(), keyHash: callerKeyHash(), expiresAt } as T;
    if ((await this.backend.put(record.id, JSON.stringify(record), now, expiresAt, MAX_RECORDS)) === "full") {
      throw this.full(now, (await this.backend.count(now)).until);
    }
    return record;
  }

  /** Keeps a build offered for `SIGN_WINDOW_MS`, for `keptMs` in all: its id, and when it must be sent by. */
  async putForSigning(
    entry: Omit<T, keyof StoredRecord>,
    keptMs: number,
  ): Promise<{ id: string; expiresAt: string; expiresInSec: number }> {
    const prepared = Date.now();
    const sendBy = prepared + SIGN_WINDOW_MS;
    const { id } = await this.put(entry, prepared + keptMs);
    return { id, expiresAt: new Date(sendBy).toISOString(), expiresInSec: Math.round((sendBy - Date.now()) / 1000) };
  }

  /** The caller's record while it lasts, `key_mismatch` for one another key prepared. */
  async get(id: string): Promise<T | "key_mismatch" | undefined> {
    const stored = await this.backend.get(id, Date.now());
    if (!stored) return undefined;
    const record = { ...(JSON.parse(stored.data) as T), ...toFacts(stored.facts) };
    return record.keyHash === callerKeyHash() ? record : "key_mismatch";
  }

  /** The caller's record while it lasts; one another key prepared is refused. */
  async own(id: string): Promise<T | undefined> {
    const record = await this.get(id);
    if (record === "key_mismatch") throw new ActionError("QUOTE_KEY_MISMATCH", OTHER_KEY[this.product]);
    return record;
  }

  /** When the record was first tracked with its own transaction: now, the first time. */
  async trackedSince(record: T): Promise<number> {
    if (record.trackedSince !== undefined) return record.trackedSince;
    const now = Date.now();
    const facts = await this.backend.setOnce(record.id, { trackedSince: String(now) }, now, record.expiresAt);
    return toFacts(facts).trackedSince ?? now;
  }

  /**
   * Records the cancel the user's wallet sent, as soon as it is named; the first one stands until it is dropped.
   * Returns the record with the cancel it holds.
   */
  async cancelSent(record: T, cancelTxHash: string): Promise<T> {
    if (record.cancelTxHash) return record;
    return this.withFacts(record, { cancelTxHash, cancelSentAt: String(Date.now()) });
  }

  /**
   * Records that the sent cancel ran on chain and was handed on, if it is still the one kept: from then it is only
   * waited for. One dropped or replaced meanwhile by another call isn't marked.
   */
  async cancelTaken(record: T, cancelTxHash: string): Promise<T> {
    const now = Date.now();
    const taken = { cancelTakenAt: String(now) };
    const stored = await this.backend.replaceIf(record.id, "cancelTxHash", cancelTxHash, taken, now);
    return { ...record, ...toFacts(stored) };
  }

  /**
   * Puts `to` in place of the sent cancel `from`, if `from` is still the one kept: for a cancel its chain shows more of
   * than of `from` (`takeCancel`). Its wait still runs from the first one named.
   */
  async cancelReplaced(record: T, from: string, to: string): Promise<T> {
    const now = Date.now();
    const stored = await this.backend.replaceIf(record.id, "cancelTxHash", from, { cancelTxHash: to }, now);
    return { ...record, ...toFacts(stored) };
  }

  /** Records the deposit relayed for its refund; the first one stands. */
  async refundRelayed(record: T, txHash: string): Promise<T> {
    if (record.refundRelayedTx !== undefined) return record;
    return this.withFacts(record, { refundRelayedTx: txHash });
  }

  /** Drops a sent cancel its own transaction shows isn't one, if it is still the one kept: another may be built. */
  async cancelDropped(record: T, cancelTxHash: string): Promise<T> {
    await this.backend.unsetIf(record.id, "cancelTxHash", cancelTxHash, CANCEL_FACTS);
    const { cancelTxHash: _hash, cancelSentAt: _at, cancelTakenAt: _taken, ...rest } = record;
    return rest as T;
  }

  private async withFacts(record: T, facts: FactFields): Promise<T> {
    const now = Date.now();
    const stored = await this.backend.setOnce(record.id, facts, now, record.expiresAt);
    // What is stored wins; a record that expired meanwhile stores nothing, and its copy carries what was asked.
    return { ...record, ...toFacts(facts), ...toFacts(stored) };
  }

  /** For `/health`: how many records are kept and until when. */
  async kept(now = Date.now()): Promise<{ open: number; openUntil: string | null }> {
    const { kept, until } = await this.backend.count(now);
    return { open: kept, openUntil: kept > 0 ? new Date(until).toISOString() : null };
  }

  /** For the heartbeat and the stop message. */
  keptNow(): number | undefined {
    return this.backend.countNow(Date.now())?.kept;
  }

  /** What a restart loses: only memory's records. */
  lostOnRestart(): string | undefined {
    if (this.backend.kind !== "memory") return undefined;
    const { kept, until } = this.backend.countNow(Date.now()) ?? { kept: 0, until: 0 };
    if (kept === 0) return undefined;
    return `${kept} prepared ${NOUN[this.product]}${kept === 1 ? "" : "s"} kept in memory until ${new Date(until).toISOString()}`;
  }

  async close(): Promise<void> {
    await this.backend.close();
  }

  /** Test only. */
  async clear(): Promise<void> {
    await this.backend.clear();
  }

  private full(now: number, until: number): ActionError {
    return new ActionError("RATE_LIMITED", FULL[this.product], {
      details: { retryAfterSec: Math.min(300, Math.max(1, Math.ceil((until - now) / 1000))), reason: "store" },
    });
  }
}
