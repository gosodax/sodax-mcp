/**
 * Prepared bridges in Redis (`REDIS_URL`), so a restart or deploy keeps them, as the swap quotes are kept.
 *
 * Each build is a hash, with sorted sets beside it for what the rules ask of all builds at once: the caps per key and
 * in all, the claimed ones' cap and `/health`'s count. Every change that reads before it writes is one Lua script, so
 * it's atomic. Expiry follows this server's clock; Redis drops a build's hash an hour after it expires, in case no
 * server sweeps, and the indexes a day after their last write.
 */

import { SODAX_ENV } from "../../constants.js";
import { type RedisClient, RedisStore, connectRedisStore } from "../redisStore.js";
import {
  type BridgeClaim,
  type BridgeHandOver,
  type BridgeRoom,
  type BridgeStore,
  CLAIMED_RETENTION_MS,
  MAX_BRIDGES,
  MAX_CLAIMED,
  MAX_OPEN_PER_KEY,
  type OpenBridges,
  type PreparedBridge,
} from "./bridgeStore.js";

// A new version for a stored shape this code can't read: the old builds are then lost, as a restart in memory loses
// them. Per SODAX env, so a canary build can never reach production's backend through a Redis shared by mistake.
const KEY_PREFIX = `sodax-mcp:bridges:v1:${SODAX_ENV}:`;
const EXPIRY_SLACK_MS = 60 * 60 * 1000;
// Past the longest a build is kept (a day once claimed), so an index outlives every build written with it.
const INDEX_TTL_MS = CLAIMED_RETENTION_MS + EXPIRY_SLACK_MS;

// Shared by every script. ARGV[1..4]: prefix, now, expiry slack, index TTL. Indexes, by bridgeId, each scored by
// expiresAt: all, pending (not handed over), unsent (not claimed), open:<keyHash> (not claimed, per key), claimed,
// handed (claimed and handed over). tx:<txHash> names the build a deposit tx is claimed for.
const LUA_COMMON = `
local p, now, slack, indexTtl = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local function k(name) return p .. name end
local function index(name, score, id)
  redis.call('ZADD', k(name), score, id)
  redis.call('PEXPIRE', k(name), indexTtl)
end
local function keep(id, expiresAt)
  redis.call('PEXPIRE', k('b:' .. id), math.max(expiresAt - now + slack, 1000))
end
local function unopen(id, keyHash)
  redis.call('ZREM', k('unsent'), id)
  if keyHash then redis.call('ZREM', k('open:' .. keyHash), id) end
end
local function drop(id)
  local held = redis.call('HMGET', k('b:' .. id), 'keyHash', 'depositTxHash')
  local keyHash = held[1]
  if held[2] then redis.call('DEL', k('tx:' .. held[2])) end
  redis.call('DEL', k('b:' .. id))
  for _, name in ipairs({'all', 'pending', 'claimed', 'handed'}) do redis.call('ZREM', k(name), id) end
  unopen(id, keyHash)
end
-- The live build a deposit tx is claimed for. A name left by a build Redis dropped itself points at nothing.
local function holder(tx)
  local id = redis.call('GET', k('tx:' .. tx))
  if not id then return nil end
  local f = redis.call('HMGET', k('b:' .. id), 'expiresAt', 'depositTxHash')
  if f[1] and tonumber(f[1]) > now and f[2] == tx then return id end
  return nil
end
local function sweep()
  for _, id in ipairs(redis.call('ZRANGEBYSCORE', k('all'), '-inf', now)) do drop(id) end
end
-- How many builds a restart would strand (not handed over, not expired), and when the last of them goes.
local function openBridges()
  local last = redis.call('ZRANGE', k('pending'), -1, -1, 'WITHSCORES')
  return redis.call('ZCOUNT', k('pending'), '(' .. ARGV[2], '+inf'), last[2] or '0'
end
`;

// ARGV[5..7]: keyHash, MAX_BRIDGES, MAX_OPEN_PER_KEY; to store a build, ARGV[8] its bridgeId and the hash's fields
// after. Returns {"ok"} or {"key" | "store", retryAt}.
const RESERVE = `${LUA_COMMON}
local keyHash, maxAll, maxPerKey = ARGV[5], tonumber(ARGV[6]), tonumber(ARGV[7])
sweep()
-- At a cap: who's full, and when the first build there expires.
local function full(set, max, who)
  -- Scored by expiry: an id whose hash Redis dropped before any sweep would otherwise count for good.
  redis.call('ZREMRANGEBYSCORE', set, '-inf', now)
  if redis.call('ZCARD', set) < max then return nil end
  return {who, redis.call('ZRANGE', set, 0, 0, 'WITHSCORES')[2]}
end
local refused = full(k('open:' .. keyHash), maxPerKey, 'key') or full(k('unsent'), maxAll, 'store')
if refused then return refused end
if ARGV[8] then
  local id = ARGV[8]
  redis.call('HSET', k('b:' .. id), unpack(ARGV, 9))
  local expiresAt = tonumber(redis.call('HGET', k('b:' .. id), 'expiresAt'))
  keep(id, expiresAt)
  index('all', expiresAt, id)
  index('pending', expiresAt, id)
  index('unsent', expiresAt, id)
  index('open:' .. keyHash, expiresAt, id)
end
return {'ok'}
`;

// ARGV[5]: bridgeId.
const DISCARD = `${LUA_COMMON}
drop(ARGV[5])
return 1
`;

// ARGV[5..8]: bridgeId, txHash, keep until, MAX_CLAIMED. Past the cap, the oldest claimed build already handed over
// gives way; one not handed over stays, past it if it must: only its build submits its deposit.
const CLAIM = `${LUA_COMMON}
local id, tx, keepUntil, maxClaimed = ARGV[5], ARGV[6], tonumber(ARGV[7]), tonumber(ARGV[8])
local b = k('b:' .. id)
local f = redis.call('HMGET', b, 'expiresAt', 'depositTxHash', 'keyHash', 'handedOver')
if not f[1] or tonumber(f[1]) <= now then return 'gone' end
if f[2] == tx then return 'claimed' end
if holder(tx) then return 'elsewhere' end
if f[2] then return 'taken' end
while redis.call('ZCARD', k('claimed')) >= maxClaimed do
  local oldest = redis.call('ZRANGE', k('handed'), 0, 0)[1]
  if not oldest then break end
  drop(oldest)
end
redis.call('HSET', b, 'depositTxHash', tx, 'expiresAt', string.format('%d', keepUntil))
redis.call('SET', k('tx:' .. tx), id, 'PX', math.max(keepUntil - now + slack, 1000))
unopen(id, f[3])
keep(id, keepUntil)
index('all', keepUntil, id)
index('claimed', keepUntil, id)
if f[4] then index('handed', keepUntil, id) else index('pending', keepUntil, id) end
return 'claimed'
`;

// ARGV[5]: txHash. Returns the bridgeId, or false.
const HOLDER_OF = `${LUA_COMMON}
return holder(ARGV[5]) or false
`;

// ARGV[5..7]: bridgeId, how, submittedAt ('' with none).
const HAND_OVER = `${LUA_COMMON}
local id, how, at = ARGV[5], ARGV[6], ARGV[7]
local b = k('b:' .. id)
if redis.call('EXISTS', b) == 0 then return 0 end
redis.call('HSET', b, 'handedOver', how)
if at ~= '' then redis.call('HSET', b, 'submittedAt', at) end
redis.call('ZREM', k('pending'), id)
if redis.call('HEXISTS', b, 'depositTxHash') == 1 then
  index('handed', tonumber(redis.call('HGET', b, 'expiresAt')), id)
end
return 1
`;

// Returns {open, until}; SWEEP drops the expired builds first.
const OPEN = `${LUA_COMMON}
return {openBridges()}
`;
const SWEEP = `${LUA_COMMON}
sweep()
return {openBridges()}
`;

// The hash's `bridge` field: what never changes, as JSON with its bigints kept. The rest are fields of their own,
// which scripts read or set.
type Fixed = Pick<PreparedBridge, "request" | "relayData" | "delivered" | "deposit">;
const toJson = (value: Fixed) =>
  JSON.stringify(value, (_, field) => (typeof field === "bigint" ? { $bigint: field.toString() } : field));
const fromJson = (text: string): Fixed =>
  JSON.parse(text, (_, field) =>
    typeof field?.$bigint === "string" && Object.keys(field).length === 1 ? BigInt(field.$bigint) : field,
  );

function toFields(bridge: PreparedBridge): string[] {
  const { request, relayData, delivered, deposit, ...state } = bridge;
  const fields: Record<string, string | number | undefined> = {
    bridge: toJson({ request, relayData, delivered, deposit }),
    ...state,
  };
  return Object.entries(fields).flatMap(([field, value]) => (value === undefined ? [] : [field, String(value)]));
}

function fromFields(hash: Record<string, string>): PreparedBridge | undefined {
  if (!hash.bridge) return undefined;
  const number = (field: string) => (hash[field] === undefined ? undefined : Number(hash[field]));
  return {
    ...fromJson(hash.bridge),
    bridgeId: hash.bridgeId,
    keyHash: hash.keyHash,
    expiresAt: Number(hash.expiresAt),
    ...(hash.depositTxHash && { depositTxHash: hash.depositTxHash }),
    ...(hash.handedOver && { handedOver: hash.handedOver as BridgeHandOver }),
    ...(hash.submittedAt && { submittedAt: number("submittedAt") }),
  };
}

const toOpen = (reply: unknown): OpenBridges => {
  const [open, until] = reply as string[];
  return { open: Number(open), until: Number(until) };
};

export class RedisBridgeStore extends RedisStore implements BridgeStore {
  private lastOpen?: OpenBridges;

  constructor(client: RedisClient, prefix: string) {
    super(client, prefix, "bridge store", [EXPIRY_SLACK_MS, INDEX_TTL_MS]);
  }

  async reserve(keyHash: string, now: number, bridge?: PreparedBridge): Promise<BridgeRoom> {
    const put = bridge ? [bridge.bridgeId, ...toFields(bridge)] : [];
    const args = [keyHash, MAX_BRIDGES, MAX_OPEN_PER_KEY, ...put];
    const [full, retryAt] = (await this.run(RESERVE, now, args)) as string[];
    return full === "ok" ? {} : { full: full as "key" | "store", retryAt: Number(retryAt) };
  }

  async get(bridgeId: string, now: number): Promise<PreparedBridge | undefined> {
    const bridge = fromFields(await this.call(() => this.client.hGetAll(`${this.prefix}b:${bridgeId}`)));
    return bridge && bridge.expiresAt > now ? bridge : undefined;
  }

  async discard(bridgeId: string): Promise<void> {
    await this.run(DISCARD, Date.now(), [bridgeId]);
  }

  async claim(bridgeId: string, txHash: string, now: number, keepUntil: number) {
    return (await this.run(CLAIM, now, [bridgeId, txHash, keepUntil, MAX_CLAIMED])) as BridgeClaim;
  }

  async holderOf(txHash: string, now: number): Promise<string | undefined> {
    return ((await this.run(HOLDER_OF, now, [txHash])) as string | null) ?? undefined;
  }

  async handOver(bridgeId: string, how: BridgeHandOver, submittedAt?: number): Promise<void> {
    await this.run(HAND_OVER, Date.now(), [bridgeId, how, submittedAt ?? ""]);
  }

  async open(now: number): Promise<OpenBridges> {
    return this.read(OPEN, now);
  }

  openNow(): OpenBridges | undefined {
    return this.lastOpen;
  }

  async sweep(now: number): Promise<void> {
    await this.read(SWEEP, now);
  }

  /** The open builds, kept for the heartbeat; after a failed read it says nothing rather than a count from before. */
  private async read(script: string, now: number): Promise<OpenBridges> {
    try {
      this.lastOpen = toOpen(await this.run(script, now, []));
      return this.lastOpen;
    } catch (error) {
      this.lastOpen = undefined;
      throw error;
    }
  }
}

export function connectRedisBridgeStore(url: string, prefix = KEY_PREFIX): RedisBridgeStore {
  return connectRedisStore(url, client => new RedisBridgeStore(client, prefix));
}
