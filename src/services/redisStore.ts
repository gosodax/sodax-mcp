/**
 * What the Redis stores share (`REDIS_URL`): a client that never waits for a Redis that's down or slow, and Lua scripts
 * run atomically under the store's own key prefix, weighing time by the caller's clock. The swap quotes and the bridge
 * builds each have a store of their own on it.
 */

import { setTimeout as sleep } from "node:timers/promises";
import { ErrorReply, createClient } from "@redis/client";
import { logger } from "./logger.js";
import { ActionError } from "./shared/errors.js";

// A store call that takes longer fails as unreachable: track and cancel are retried, a quote or a build is refused.
const CALL_TIMEOUT_MS = 2_000;
const RETRY_AFTER_SEC = 30;
// Replies a Redis gives while it starts (replaying its append-only file), fails over or runs a slow script.
const TRANSIENT_REPLY = /^(LOADING|READONLY|MASTERDOWN|BUSY|TRYAGAIN)\b/;
// Any other error Redis answers with (a script bug, a full Redis, a key of another type, a wrong password) won't pass
// by itself: a fault, not an outage.
const isRefusal = (error: unknown): error is ErrorReply =>
  error instanceof ErrorReply && !TRANSIENT_REPLY.test(error.message);
const WARN_EVERY_MS = 60 * 1000;

function newClient(url: string) {
  return createClient({
    url,
    // A call while Redis is down fails at once instead of waiting in a queue for it to come back.
    disableOfflineQueue: true,
    socket: { connectTimeout: 5_000, reconnectStrategy: retries => Math.min(100 * 2 ** retries, 5_000) },
  });
}

export type RedisClient = ReturnType<typeof newClient>;

export abstract class RedisStore {
  readonly kind = "redis";
  private lastWarningAt = Number.NEGATIVE_INFINITY;
  /** Why Redis refuses the connection (a wrong password, a db it doesn't have), until it connects. */
  private refusal?: ErrorReply;

  /** `name` says which store in errors and logs; `common` are the script arguments after the prefix and the clock. */
  constructor(
    protected readonly client: RedisClient,
    protected readonly prefix: string,
    private readonly name: string,
    private readonly common: (string | number)[],
  ) {}

  /**
   * A store call, or `unreachable`: it never waits for a Redis that's down or slow. Redis may still run a call that
   * timed out; `late` gets its reply then.
   */
  protected async call<T>(op: () => Promise<T>, late?: (reply: T) => void): Promise<T> {
    if (!this.client.isReady) throw this.refusal ? this.refused(this.refusal) : this.unreachable();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`No reply within ${CALL_TIMEOUT_MS} ms`)), CALL_TIMEOUT_MS);
    });
    let reply: Promise<T> | undefined;
    try {
      reply = op();
      return await Promise.race([reply, timeout]);
    } catch (error) {
      // Not an outage, so it's logged every time and alerts. A Redis loading its data or failing over will pass.
      if (isRefusal(error)) throw this.refused(error);
      if (late) reply?.then(late, () => {});
      this.warn(error, `A ${this.name} call failed`);
      throw this.unreachable();
    } finally {
      clearTimeout(timer);
    }
  }

  private unreachable(): ActionError {
    return new ActionError("UPSTREAM_UNAVAILABLE", `This server can't reach its ${this.name} right now.`, {
      details: { retryAfterSec: RETRY_AFTER_SEC },
    });
  }

  private refused(error: ErrorReply): ActionError {
    logger.error({ err: error }, `The ${this.name} refused a call`);
    return new ActionError("INTERNAL", `The ${this.name} refused a call.`);
  }

  /** A connection that failed: one Redis refused stays a fault for every call until it connects. */
  connectionFailed(error: unknown): void {
    this.refusal = isRefusal(error) ? error : undefined;
    this.warn(error, `The ${this.name}'s connection failed`);
  }

  connected(): void {
    this.refusal = undefined;
    logger.info(`Connected to the ${this.name}`);
  }

  /** ARGV[1] is the prefix, ARGV[2] the caller's clock, then `common`, then `args`. */
  protected run(
    script: string,
    now: number,
    args: (string | number)[],
    late?: (reply: unknown) => void,
  ): Promise<unknown> {
    const argv = [this.prefix, now, ...this.common, ...args].map(String);
    return this.call(() => this.client.eval(script, { arguments: argv }), late);
  }

  /** Once a minute at most: a Redis that's down fails every call, and the client retries every few seconds. */
  warn(error: unknown, message: string): void {
    const now = Date.now();
    if (now - this.lastWarningAt < WARN_EVERY_MS) return;
    this.lastWarningAt = now;
    logger.warn({ err: error }, message);
  }

  /** Test only. */
  async clear(): Promise<void> {
    for await (const keys of this.client.scanIterator({ MATCH: `${this.prefix}*`, COUNT: 500 })) {
      if (keys.length > 0) await this.client.del(keys);
    }
  }

  /** Once Redis first answers, or after `ms` without it: a server still starts with Redis down. */
  ready(ms: number): Promise<void> {
    if (this.client.isReady) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.client.off("ready", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.client.once("ready", done);
    });
  }

  /** Waits for the calls in flight, as long as one may take; one that's still connecting stops trying. */
  async close(): Promise<void> {
    if (this.client.isReady) {
      const closed = this.client.close().then(
        () => true,
        () => true,
      );
      // A Redis that stopped answering would hold the close, and the process, open.
      if (!(await Promise.race([closed, sleep(CALL_TIMEOUT_MS, false, { ref: false })]))) this.client.destroy();
    } else if (this.client.isOpen) this.client.destroy();
  }
}

/**
 * A store on `url`, connecting in the background: until Redis answers, its calls fail as unreachable, and nothing
 * falls back to memory. The client reconnects for as long as the server runs.
 */
export function connectRedisStore<T extends RedisStore>(url: string, make: (client: RedisClient) => T): T {
  const client = newClient(url);
  const store = make(client);
  // Without a listener, a connection error would be thrown as an uncaught exception and stop the server.
  client.on("error", error => store.connectionFailed(error));
  client.on("ready", () => store.connected());
  // Settles only once connected, or when closed: until then each failure comes through the listener above.
  client.connect().catch(() => {});
  return store;
}
/** `REDIS_URL`: a `redis://` or `rediss://` URL, or unset. Anything else stops the server; never echoed, as it may hold a password. */
export function parseRedisUrl(value: string | undefined): string | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  let protocol: string | undefined;
  try {
    protocol = new URL(text).protocol;
  } catch {}
  if (protocol !== "redis:" && protocol !== "rediss:") throw new Error("REDIS_URL must be a redis:// or rediss:// URL");
  return text;
}
