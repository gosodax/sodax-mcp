/**
 * A real Redis for the record store's tests: CI starts one and sets `REDIS_TEST_URL`; locally it opts in. Each backend
 * gets its own key prefix, so test files never share keys.
 */

import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { type RedisRecordBackend, connectRedisRecordBackend } from "../redisRecordStore.js";

const url = process.env.REDIS_TEST_URL;
if (process.env.CI && !url) throw new Error("Set REDIS_TEST_URL: CI tests the Redis record store too");

/** The Redis to test against, or none. */
export const REDIS_URLS = url ? [url] : [];

/** A backend on `url` once Redis answers it, or the test fails. */
export async function openRedisBackend(url: string, prefix = `test:${randomUUID()}:`): Promise<RedisRecordBackend> {
  const backend = connectRedisRecordBackend(url, prefix, "test store");
  await vi.waitFor(() => backend.count(Date.now()), { timeout: 5_000, interval: 50 });
  return backend;
}
