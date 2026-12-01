/**
 * What a prepared swap or bridge leaves behind for its track and cancel calls: the data submit-tx needs, by id, kept
 * until it expires. In memory by default, where a restart loses it; in Redis when `REDIS_URL` is set.
 *
 * A record belongs to the API key that prepared it. It is written once and never edited, but for two facts that are
 * each set once and never cleared: when it was first tracked, and the cancel its user sent.
 */

import { randomUUID } from "node:crypto";
import { callerKeyHash } from "../requestContext.js";
import { ActionError, type Product } from "./errors.js";

/** The most records a store keeps: past it a prepare is refused until one expires. Nothing is evicted. */
export const MAX_RECORDS = 10_000;

/** The facts a record gains after it was put: each set once. */
export interface RecordFacts {
  /** Epoch ms of the first track call for it: its waits are bounded from here. */
  trackedSince?: number;
  /** The cancel its user's wallet sent, and when this server took it. */
  cancelTxHash?: string;
  cancelSentAt?: number;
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
 * store is full; `setOnce` sets each fact that isn't set yet and returns all of them as they stand.
 */
export interface RecordBackend {
  readonly kind: "memory" | "redis";
  /** `max` is the cap to keep to: always `MAX_RECORDS` but in tests. */
  put(id: string, data: string, now: number, expiresAt: number, max: number): Promise<"stored" | "full">;
  get(id: string, now: number): Promise<{ data: string; facts: FactFields } | undefined>;
  setOnce(id: string, facts: FactFields, now: number, expiresAt: number): Promise<FactFields>;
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
};

/** Every fact, with how its stored text reads back: the one list both backends go by. */
const FACT_PARSERS = {
  trackedSince: Number,
  cancelTxHash: String,
  cancelSentAt: Number,
} satisfies { [Fact in keyof RecordFacts]-?: (text: string) => RecordFacts[Fact] };
export const FACT_NAMES = Object.keys(FACT_PARSERS) as (keyof RecordFacts)[];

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

  /** The caller's record while it lasts, `key_mismatch` for one another key prepared. */
  async get(id: string): Promise<T | "key_mismatch" | undefined> {
    const stored = await this.backend.get(id, Date.now());
    if (!stored) return undefined;
    const record = { ...(JSON.parse(stored.data) as T), ...toFacts(stored.facts) };
    return record.keyHash === callerKeyHash() ? record : "key_mismatch";
  }

  /** When the record was first tracked: now, the first time. */
  async trackedSince(record: T): Promise<number> {
    if (record.trackedSince !== undefined) return record.trackedSince;
    const now = Date.now();
    const facts = await this.backend.setOnce(record.id, { trackedSince: String(now) }, now, record.expiresAt);
    return toFacts(facts).trackedSince ?? now;
  }

  /** Records the cancel the user sent; the first one stands. Returns the record with the cancel it holds. */
  async cancelSent(record: T, cancelTxHash: string): Promise<T> {
    const now = Date.now();
    const facts = await this.backend.setOnce(
      record.id,
      { cancelTxHash, cancelSentAt: String(now) },
      now,
      record.expiresAt,
    );
    return { ...record, cancelTxHash, cancelSentAt: now, ...toFacts(facts) };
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
    return `${kept} prepared ${this.product}${kept === 1 ? "" : "s"} kept in memory until ${new Date(until).toISOString()}`;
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
      nextStep: `Tell the user too many ${this.product}s were prepared here, and wait retryAfterSec seconds before preparing again.`,
      details: { retryAfterSec: Math.min(300, Math.max(1, Math.ceil((until - now) / 1000))), reason: "store" },
    });
  }
}
