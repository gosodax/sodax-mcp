import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runWithRequestContext } from "../requestContext.js";
import { REDIS_URLS, openRedisBackend } from "./__fixtures__/redis.js";
import type { ActionError } from "./errors.js";
import {
  LAST_ANSWER_MS,
  MAX_RECORDS,
  MemoryRecordBackend,
  type RecordBackend,
  Records,
  SEND_GRACE_MS,
  SIGN_WINDOW_MS,
  type StoredRecord,
  keepMs,
} from "./recordStore.js";

// Ahead of any real clock: Redis expires keys by its own, so a record put "now" must still be alive there.
const NOW = Date.parse("2099-01-01T12:00:00Z");
const MINUTE = 60_000;
const TX = `0x${"a".repeat(64)}`;

interface Note extends StoredRecord {
  payload: string;
}

const BACKENDS: { kind: RecordBackend["kind"]; open: () => Promise<RecordBackend> }[] = [
  { kind: "memory", open: async () => new MemoryRecordBackend() },
  ...REDIS_URLS.map(url => ({ kind: "redis" as const, open: () => openRedisBackend(url) })),
];

const asKey = <T>(apiKey: string, fn: () => T) => runWithRequestContext({ apiKey }, fn);
const refusal = (call: Promise<unknown>) =>
  call.then(
    () => {
      throw new Error("not refused");
    },
    (error: unknown) => error as ActionError,
  );

describe.each(BACKENDS)("records in $kind", ({ kind, open }) => {
  let backend: RecordBackend;
  const notes = new Records<Note>("swap");

  beforeAll(async () => {
    backend = await open();
    notes.use(backend);
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await backend.clear();
  });
  afterAll(() => backend.close());

  const put = (payload = "p", ttl = 10 * MINUTE) => asKey("sodax_a", () => notes.put({ payload }, NOW + ttl));

  it("keeps a record under a new id for the key that put it", async () => {
    const kept = await put("hello");
    expect(kept).toMatchObject({ payload: "hello", expiresAt: NOW + 10 * MINUTE });
    expect(kept.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await asKey("sodax_a", () => notes.get(kept.id))).toEqual(kept);
    expect((await put("other")).id).not.toBe(kept.id);
  });

  it("keeps a build for signing: sent by the window's end, kept for the whole of keptMs", async () => {
    const kept = await asKey("sodax_a", () => notes.putForSigning({ payload: "p" }, keepMs(45 * MINUTE)));
    expect(kept).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      expiresAt: new Date(NOW + SIGN_WINDOW_MS).toISOString(),
      expiresInSec: SIGN_WINDOW_MS / 1000,
    });
    // One sent at the very end of its grace is still followed for the whole wait, and answered after it.
    expect(await asKey("sodax_a", () => notes.get(kept.id))).toMatchObject({
      expiresAt: NOW + SIGN_WINDOW_MS + SEND_GRACE_MS + 45 * MINUTE + LAST_ANSWER_MS,
    });
  });

  it("answers key_mismatch to another key, and nothing for an unknown id", async () => {
    const kept = await put();
    expect(await asKey("sodax_b", () => notes.get(kept.id))).toBe("key_mismatch");
    expect(await asKey("sodax_a", () => notes.get("00000000-0000-4000-8000-000000000000"))).toBeUndefined();
  });

  it("drops a record at its expiry, by the caller's clock", async () => {
    const kept = await put("p", MINUTE);
    vi.setSystemTime(NOW + MINUTE - 1);
    expect(await asKey("sodax_a", () => notes.get(kept.id))).toBeDefined();
    vi.setSystemTime(NOW + MINUTE);
    expect(await asKey("sodax_a", () => notes.get(kept.id))).toBeUndefined();
  });

  it("sets when a record was first tracked once", async () => {
    const kept = await put();
    vi.setSystemTime(NOW + 1_000);
    expect(await notes.trackedSince(kept)).toBe(NOW + 1_000);
    vi.setSystemTime(NOW + 9_000);
    // A second server still holds the copy it read before the first write.
    expect(await notes.trackedSince(kept)).toBe(NOW + 1_000);
    const read = await asKey("sodax_a", () => notes.get(kept.id));
    expect(read).toMatchObject({ trackedSince: NOW + 1_000 });
    // With the fact on its copy, nothing is written or read.
    vi.setSystemTime(NOW + 20_000);
    expect(await notes.trackedSince(read as Note)).toBe(NOW + 1_000);
  });

  it("keeps the first cancel sent, whatever comes after", async () => {
    const kept = await put();
    const first = await notes.cancelSent(kept, TX);
    expect(first).toMatchObject({ cancelTxHash: TX, cancelSentAt: NOW });
    vi.setSystemTime(NOW + 5_000);
    const second = await notes.cancelSent(kept, `0x${"b".repeat(64)}`);
    expect(second).toMatchObject({ cancelTxHash: TX, cancelSentAt: NOW });
    expect(await asKey("sodax_a", () => notes.get(kept.id))).toMatchObject({ cancelTxHash: TX, cancelSentAt: NOW });
  });

  it("drops a sent cancel only while it is the one kept, and then takes another", async () => {
    const OTHER = `0x${"b".repeat(64)}`;
    const kept = await put();
    const first = await notes.cancelSent(kept, TX);
    // Another cancel than the one kept is never dropped in its place.
    await notes.cancelDropped(first, OTHER);
    expect(await asKey("sodax_a", () => notes.get(kept.id))).toMatchObject({ cancelTxHash: TX });
    const dropped = await notes.cancelDropped(first, TX);
    expect(dropped).not.toHaveProperty("cancelTxHash");
    const read = await asKey("sodax_a", () => notes.get(kept.id));
    expect(read).not.toHaveProperty("cancelTxHash");
    expect(read).not.toHaveProperty("cancelSentAt");
    vi.setSystemTime(NOW + 5_000);
    expect(await notes.cancelSent(dropped, OTHER)).toMatchObject({ cancelTxHash: OTHER, cancelSentAt: NOW + 5_000 });
  });

  it("replaces a sent cancel only while it is the one kept, keeping when it was first named", async () => {
    const OTHER = `0x${"b".repeat(64)}`;
    const kept = await notes.cancelSent(await put(), TX);
    vi.setSystemTime(NOW + 5_000);
    expect(await notes.cancelReplaced(kept, OTHER, `0x${"d".repeat(64)}`)).toMatchObject({ cancelTxHash: TX });
    expect(await notes.cancelReplaced(kept, TX, OTHER)).toMatchObject({ cancelTxHash: OTHER, cancelSentAt: NOW });
    expect(await asKey("sodax_a", () => notes.get(kept.id))).toMatchObject({ cancelTxHash: OTHER, cancelSentAt: NOW });
  });

  it("sets when a sent cancel was taken, and drops it with the cancel", async () => {
    const sent = await notes.cancelSent(await put(), TX);
    const taken = await notes.cancelTaken(sent, TX);
    expect(taken).toMatchObject({ cancelTxHash: TX, cancelTakenAt: NOW });
    await notes.cancelDropped(taken, TX);
    expect(await asKey("sodax_a", () => notes.get(sent.id))).not.toHaveProperty("cancelTakenAt");
  });

  it("marks no cancel taken that is no longer the one kept", async () => {
    const OTHER = `0x${"b".repeat(64)}`;
    const sent = await notes.cancelSent(await put(), TX);
    // Dropped by another call meanwhile: nothing is left taken for the next cancel named to inherit.
    await notes.cancelDropped(sent, TX);
    await notes.cancelTaken(sent, TX);
    expect(await asKey("sodax_a", () => notes.get(sent.id))).not.toHaveProperty("cancelTakenAt");
    // Replaced meanwhile: the one kept now was never handed on.
    const again = await notes.cancelSent((await asKey("sodax_a", () => notes.get(sent.id))) as typeof sent, TX);
    await notes.cancelReplaced(again, TX, OTHER);
    await notes.cancelTaken(again, TX);
    expect(await asKey("sodax_a", () => notes.get(sent.id))).toMatchObject({ cancelTxHash: OTHER });
    expect(await asKey("sodax_a", () => notes.get(sent.id))).not.toHaveProperty("cancelTakenAt");
  });

  it("writes no fact to a record that expired, and doesn't bring it back", async () => {
    const kept = await put("p", MINUTE);
    vi.setSystemTime(NOW + 2 * MINUTE);
    expect(await notes.trackedSince(kept)).toBe(NOW + 2 * MINUTE);
    expect(await asKey("sodax_a", () => notes.get(kept.id))).toBeUndefined();
    expect((await notes.kept()).open).toBe(0);
  });

  it("counts what it keeps and until when", async () => {
    expect(await notes.kept()).toEqual({ open: 0, openUntil: null });
    await put("a", 5 * MINUTE);
    await put("b", 10 * MINUTE);
    expect(await notes.kept()).toEqual({ open: 2, openUntil: new Date(NOW + 10 * MINUTE).toISOString() });
    expect(notes.keptNow()).toBe(2);
    vi.setSystemTime(NOW + 6 * MINUTE);
    expect((await notes.kept()).open).toBe(1);
  });

  it("refuses a put once the backend is full, and never drops a record to make room", async () => {
    expect(await backend.put("one", "{}", NOW, NOW + MINUTE, 1)).toBe("stored");
    expect(await backend.put("two", "{}", NOW, NOW + MINUTE, 1)).toBe("full");
    expect(await backend.get("one", NOW)).toBeDefined();
    // Room comes back when a record expires.
    expect(await backend.put("two", "{}", NOW + MINUTE, NOW + 2 * MINUTE, 1)).toBe("stored");
  });

  it(`says what a restart loses only in memory (${kind})`, async () => {
    expect(notes.lostOnRestart()).toBeUndefined();
    await put();
    const lost = notes.lostOnRestart();
    if (kind === "memory")
      expect(lost).toBe(`1 prepared swap kept in memory until ${new Date(NOW + 10 * MINUTE).toISOString()}`);
    else expect(lost).toBeUndefined();
  });
});

describe("a full store", () => {
  it("refuses a prepare as RATE_LIMITED with the wait until the next record expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const full: RecordBackend = {
      ...new MemoryRecordBackend(),
      kind: "memory",
      put: async () => "full",
      get: async () => undefined,
      setOnce: async () => ({}),
      unsetIf: async () => {},
      replaceIf: async () => ({}),
      count: async () => ({ kept: MAX_RECORDS, until: NOW + 90_000 }),
      countNow: () => ({ kept: MAX_RECORDS, until: NOW + 90_000 }),
      clear: async () => {},
      close: async () => {},
    };
    const notes = new Records<Note>("bridge");
    notes.use(full);
    for (const call of [notes.checkRoom(), notes.put({ payload: "p" }, NOW + MINUTE)]) {
      const error = await refusal(call);
      expect(error.code).toBe("RATE_LIMITED");
      expect(error.message).toBe("This server holds too many prepared bridges right now.");
      expect(error.details).toEqual({ retryAfterSec: 90, reason: "store" });
    }
    vi.useRealTimers();
  });
});
