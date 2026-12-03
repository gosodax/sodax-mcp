/**
 * Records in Redis (`REDIS_URL`), so a restart or a second server keeps them. Each record is a hash that expires by
 * itself; a sorted set of ids by expiry counts them. Plain commands in transactions, and two scripts (EVAL) to replace or clear a sent
 * cancel only while it is still the one kept.
 */

import { type RedisClient, RedisStore, connectRedisStore } from "../redisStore.js";
import { FACT_NAMES, type FactFields, type RecordBackend, type RecordFacts } from "./recordStore.js";

// A hash outlives its record by this much, so a Redis clock behind this server's never drops one early; `get` weighs
// expiry by the caller's clock.
const EXPIRY_SLACK_MS = 60 * 1000;

// ARGV: prefix, clock, id, the fact, the value it must hold, then the facts to set, as name and value. Returns the hash.
const REPLACE_IF = `
local key = ARGV[1] .. 'r:' .. ARGV[3]
if redis.call('HGET', key, ARGV[4]) == ARGV[5] then
  for i = 6, #ARGV, 2 do redis.call('HSET', key, ARGV[i], ARGV[i + 1]) end
end
return redis.call('HGETALL', key)
`;

// ARGV: prefix, clock, id, the fact, the value it must hold, then the facts to clear.
const UNSET_IF = `
local key = ARGV[1] .. 'r:' .. ARGV[3]
if redis.call('HGET', key, ARGV[4]) ~= ARGV[5] then return 0 end
return redis.call('HDEL', key, unpack(ARGV, 6))
`;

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

  async unsetIf(id: string, fact: keyof RecordFacts, value: string, facts: (keyof RecordFacts)[]): Promise<void> {
    await this.run(UNSET_IF, Date.now(), [id, fact, value, ...facts]);
  }

  async replaceIf(
    id: string,
    fact: keyof RecordFacts,
    value: string,
    facts: FactFields,
    now: number,
  ): Promise<FactFields> {
    const pairs = Object.entries(facts).flatMap(([name, text]) => (text === undefined ? [] : [name, text]));
    const flat = (await this.run(REPLACE_IF, now, [id, fact, value, ...pairs])) as string[];
    const hash = Object.fromEntries(flat.flatMap((entry, i) => (i % 2 === 0 ? [[entry, flat[i + 1]]] : [])));
    return hash.data && Number(hash.expiresAt) > now ? factsOf(hash) : {};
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
