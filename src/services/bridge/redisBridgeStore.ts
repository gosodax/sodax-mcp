/**
 * Prepared bridges in Redis (`REDIS_URL`), so a restart or deploy keeps them, as the swap quotes are kept.
 *
 * Each build is a hash, with sorted sets beside it for what the rules ask of all builds at once: the caps per key, per
 * client and in all, which one gives way, the claimed ones' cap and `/health`'s count. Every change that reads before it
 * writes is one Lua script, so it's atomic. Expiry follows this server's clock; Redis drops a build's hash an hour after
 * it expires, in case no server sweeps, and the indexes a day after their last write.
 */

import { SODAX_ENV } from "../../constants.js";
import { type RedisClient, RedisStore, connectRedisStore } from "../redisStore.js";
import { MAX_OPEN_PER_CLIENT } from "../signWindow.js";
import {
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

// Shared by every script. ARGV[1..4]: prefix, now, expiry slack, index TTL. Indexes, by bridgeId: all (score:
// expiresAt), pending (not handed over; expiresAt), unsent (not claimed; signWindow's freesAt), open:<keyHash> and
// client:<clientId> (not claimed, per key and per client; freesAt), claimed (expiresAt), handed (claimed and handed
// over; expiresAt).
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
local function freesAt(id)
  local f = redis.call('HMGET', k('b:' .. id), 'signBy', 'heldUntil')
  return math.max(tonumber(f[1]) or 0, tonumber(f[2]) or 0)
end
local function unopen(id, keyHash, clientId)
  redis.call('ZREM', k('unsent'), id)
  if keyHash then redis.call('ZREM', k('open:' .. keyHash), id) end
  if clientId then redis.call('ZREM', k('client:' .. clientId), id) end
end
local function drop(id)
  local f = redis.call('HMGET', k('b:' .. id), 'keyHash', 'clientId')
  redis.call('DEL', k('b:' .. id))
  for _, name in ipairs({'all', 'pending', 'claimed', 'handed'}) do redis.call('ZREM', k(name), id) end
  unopen(id, f[1], f[2])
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

// ARGV[5..9]: keyHash, clientId ('' without one), MAX_BRIDGES, MAX_OPEN_PER_KEY, MAX_OPEN_PER_CLIENT; to store a build,
// ARGV[10] its bridgeId and the hash's fields after. Returns {"ok"} or {"key" | "client" | "store", retryAt}.
const RESERVE = `${LUA_COMMON}
local keyHash, clientId = ARGV[5], ARGV[6]
local maxAll, maxPerKey, maxPerClient = tonumber(ARGV[7]), tonumber(ARGV[8]), tonumber(ARGV[9])
sweep()
-- At a cap, the build there that frees first gives way if it can; otherwise who's full, and when it can.
local function room(set, max, full)
  if redis.call('ZCARD', set) < max then return nil end
  local first = redis.call('ZRANGE', set, 0, 0, 'WITHSCORES')
  if tonumber(first[2]) > now then return {full, first[2]} end
  redis.call('ZREM', set, first[1])
  drop(first[1])
  return nil
end
local full = room(k('open:' .. keyHash), maxPerKey, 'key')
  or (clientId ~= '' and room(k('client:' .. clientId), maxPerClient, 'client'))
  or room(k('unsent'), maxAll, 'store')
if full then return full end
if ARGV[10] then
  local id = ARGV[10]
  redis.call('HSET', k('b:' .. id), unpack(ARGV, 11))
  local expiresAt, frees = tonumber(redis.call('HGET', k('b:' .. id), 'expiresAt')), freesAt(id)
  keep(id, expiresAt)
  index('all', expiresAt, id)
  index('pending', expiresAt, id)
  index('unsent', frees, id)
  index('open:' .. keyHash, frees, id)
  if clientId ~= '' then index('client:' .. clientId, frees, id) end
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
local f = redis.call('HMGET', b, 'expiresAt', 'depositTxHash', 'keyHash', 'clientId', 'handedOver')
if not f[1] or tonumber(f[1]) <= now then return 'gone' end
if f[2] then
  if f[2] == tx then return 'claimed' end
  return 'taken'
end
while redis.call('ZCARD', k('claimed')) >= maxClaimed do
  local oldest = redis.call('ZRANGE', k('handed'), 0, 0)[1]
  if not oldest then break end
  drop(oldest)
end
redis.call('HSET', b, 'depositTxHash', tx, 'expiresAt', string.format('%d', keepUntil))
unopen(id, f[3], f[4])
keep(id, keepUntil)
index('all', keepUntil, id)
index('claimed', keepUntil, id)
if f[5] then index('handed', keepUntil, id) else index('pending', keepUntil, id) end
return 'claimed'
`;

// ARGV[5..6]: bridgeId, until. A build not yet claimed moves in the indexes that weigh when it can give way; XX: a
// claimed one is in none of them.
const HOLD = `${LUA_COMMON}
local id = ARGV[5]
local b = k('b:' .. id)
if redis.call('EXISTS', b) == 0 then return 0 end
redis.call('HSET', b, 'heldUntil', ARGV[6])
local f = redis.call('HMGET', b, 'keyHash', 'clientId')
local frees = freesAt(id)
redis.call('ZADD', k('unsent'), 'XX', frees, id)
redis.call('ZADD', k('open:' .. f[1]), 'XX', frees, id)
if f[2] then redis.call('ZADD', k('client:' .. f[2]), 'XX', frees, id) end
return 1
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
    ...(hash.clientId && { clientId: hash.clientId }),
    signBy: Number(hash.signBy),
    expiresAt: Number(hash.expiresAt),
    ...(hash.depositTxHash && { depositTxHash: hash.depositTxHash }),
    ...(hash.handedOver && { handedOver: hash.handedOver as BridgeHandOver }),
    ...(hash.submittedAt && { submittedAt: number("submittedAt") }),
    ...(hash.heldUntil && { heldUntil: number("heldUntil") }),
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

  async reserve(
    keyHash: string,
    clientId: string | undefined,
    now: number,
    bridge?: PreparedBridge,
  ): Promise<BridgeRoom> {
    const put = bridge ? [bridge.bridgeId, ...toFields(bridge)] : [];
    const args = [keyHash, clientId ?? "", MAX_BRIDGES, MAX_OPEN_PER_KEY, MAX_OPEN_PER_CLIENT, ...put];
    const [full, retryAt] = (await this.run(RESERVE, now, args)) as string[];
    return full === "ok" ? {} : { full: full as "key" | "client" | "store", retryAt: Number(retryAt) };
  }

  async get(bridgeId: string, now: number): Promise<PreparedBridge | undefined> {
    const bridge = fromFields(await this.call(() => this.client.hGetAll(`${this.prefix}b:${bridgeId}`)));
    return bridge && bridge.expiresAt > now ? bridge : undefined;
  }

  async discard(bridgeId: string): Promise<void> {
    await this.run(DISCARD, Date.now(), [bridgeId]);
  }

  async claim(bridgeId: string, txHash: string, now: number, keepUntil: number) {
    return (await this.run(CLAIM, now, [bridgeId, txHash, keepUntil, MAX_CLAIMED])) as "claimed" | "taken" | "gone";
  }

  async hold(bridgeId: string, until: number): Promise<void> {
    await this.run(HOLD, Date.now(), [bridgeId, until]);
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
