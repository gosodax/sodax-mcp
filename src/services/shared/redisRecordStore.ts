/**
 * Records in Redis (`REDIS_URL`), so a restart or a second server keeps them. Each record is a hash that expires by
 * itself; a sorted set of ids by expiry counts them. Plain commands in transactions, no scripts: nothing here needs
 * two servers to agree on more than "set once".
 */

import { type RedisClient, RedisStore, connectRedisStore } from "../redisStore.js";
import { FACT_NAMES, type FactFields, type RecordBackend } from "./recordStore.js";

// A hash outlives its record by this much, so a Redis clock behind this server's never drops one early; `get` weighs
// expiry by the caller's clock.
const EXPIRY_SLACK_MS = 60 * 1000;

const factsOf = (hash: Record<string, string>): FactFields =>
  Object.fromEntries(FACT_NAMES.flatMap(field => (hash[field] ? [[field, hash[field]]] : [])));

export class RedisRecordBackend extends RedisStore implements RecordBackend {
  private last?: { kept: number; until: number };

  constructor(client: RedisClient, prefix: string, name: string) {
    super(client, prefix, name, []);
  }

  private key(id: string): string {
    return `${this.prefix}r:${id}`;
  }

  private get index(): string {
    return `${this.prefix}idx`;
  }

  async put(id: string, data: string, now: number, expiresAt: number, max: number): Promise<"stored" | "full"> {
    // Two servers at the cap can both pass this count: the cap bounds memory, and may be passed by a few.
    if ((await this.count(now)).kept >= max) return "full";
    await this.call(() =>
      this.client
        .multi()
        .hSet(this.key(id), { data, expiresAt: String(expiresAt) })
        .pExpireAt(this.key(id), expiresAt + EXPIRY_SLACK_MS)
        .zAdd(this.index, { score: expiresAt, value: id })
        .exec(),
    );
    return "stored";
  }

  async get(id: string, now: number): Promise<{ data: string; facts: FactFields } | undefined> {
    const hash = await this.call(() => this.client.hGetAll(this.key(id)));
    if (!hash.data || Number(hash.expiresAt) <= now) return undefined;
    return { data: hash.data, facts: factsOf(hash) };
  }

  async setOnce(id: string, facts: FactFields, now: number, expiresAt: number): Promise<FactFields> {
    if (expiresAt <= now) return {};
    const key = this.key(id);
    // One transaction: each fact is set if it isn't yet, and the record's expiry stands. The record may have gone since
    // it was read: the hash these writes made then expires with it.
    const multi = this.client.multi();
    for (const field of FACT_NAMES) {
      const value = facts[field];
      if (value !== undefined) multi.hSetNX(key, field, value);
    }
    multi.pExpireAt(key, expiresAt + EXPIRY_SLACK_MS).hGetAll(key);
    const replies = await this.call(() => multi.exec());
    const hash = replies.at(-1) as unknown as Record<string, string> | undefined;
    return hash?.data ? factsOf(hash) : {};
  }

  async count(now: number): Promise<{ kept: number; until: number }> {
    const replies = await this.call(() =>
      this.client
        .multi()
        .zRemRangeByScore(this.index, "-inf", now)
        .zCard(this.index)
        .zRangeWithScores(this.index, -1, -1)
        .exec(),
    );
    const kept = Number(replies[1]);
    const [latest] = replies[2] as unknown as { score: number }[];
    this.last = { kept, until: latest?.score ?? 0 };
    return this.last;
  }

  countNow(): { kept: number; until: number } | undefined {
    return this.last;
  }
}

export function connectRedisRecordBackend(url: string, prefix: string, name: string): RedisRecordBackend {
  return connectRedisStore(url, client => new RedisRecordBackend(client, prefix, name));
}
