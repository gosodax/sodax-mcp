import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runWithRequestContext } from "../requestContext.js";
import { REDIS_URLS } from "../swap/__fixtures__/redis.js";
import type { ActionError } from "../swap/errors.js";
import type { BridgeStore } from "./bridgeStore.js";
import { MemoryBridgeStore } from "./memoryBridgeStore.js";
import { connectRedisBridgeStore } from "./redisBridgeStore.js";
import {
  type PreparedBridge,
  bridgesLostOnRestart,
  checkBridgeRoom,
  claimBridge,
  clearBridgeStore,
  getBridge,
  holdBridge,
  markHandedOver,
  openBridges,
  putBridge,
  useBridgeStore,
} from "./store.js";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TX = `0x${"a".repeat(64)}`;

// The same tests run against Redis when there's one to test (swap/__fixtures__/redis.ts).
const STORES: { kind: BridgeStore["kind"]; open: () => Promise<BridgeStore> }[] = [
  { kind: "memory", open: async () => new MemoryBridgeStore() },
  ...REDIS_URLS.map(url => ({
    kind: "redis" as const,
    open: async () => {
      const store = connectRedisBridgeStore(url, `test:${randomUUID()}:`);
      await vi.waitFor(() => store.open(Date.now()), { timeout: 5_000, interval: 50 });
      return store;
    },
  })),
];

const entry = {
  request: {
    srcChainKey: "0xa4b1.arbitrum",
    srcAddress: `0x${"1".repeat(40)}`,
    srcToken: `0x${"2".repeat(40)}`,
    amount: 1n,
    dstChainKey: "0x2105.base",
    dstToken: `0x${"3".repeat(40)}`,
    recipient: `0x${"1".repeat(40)}`,
  },
  relayData: { address: `0x${"4".repeat(40)}`, payload: "0x" },
  delivered: 1n,
};
const asKey = <T>(apiKey: string, fn: () => T) => runWithRequestContext({ apiKey }, fn);
const asClient = <T>(clientId: string, apiKey: string, fn: () => T) => runWithRequestContext({ apiKey, clientId }, fn);
/** What `call` threw. */
const refusal = (call: Promise<unknown>) =>
  call.then(
    () => {
      throw new Error("not refused");
    },
    (error: unknown) => error as ActionError,
  );
/** `count` builds, a batch at a time: Redis answers faster so. */
async function builds(count: number, put: (i: number) => Promise<PreparedBridge>) {
  const kept: PreparedBridge[] = [];
  for (let from = 0; from < count; from += 500) {
    kept.push(...(await Promise.all(Array.from({ length: Math.min(500, count - from) }, (_, i) => put(from + i)))));
  }
  return kept;
}

describe.each(STORES)("prepared bridges in $kind", ({ kind, open }) => {
  let store: BridgeStore;

  beforeAll(async () => {
    store = await open();
  });

  afterAll(async () => {
    await store.clear();
    await store.close();
    useBridgeStore(new MemoryBridgeStore());
  });

  beforeEach(async () => {
    // Real timeouts, so the Redis client and its call timeout run as usual.
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setInterval", "clearInterval"] });
    useBridgeStore(store);
    await clearBridgeStore();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("tells a deploy how many builds a restart would strand, and until when", async () => {
    const kept = await asKey("deploy", () => putBridge(entry));
    expect(await openBridges()).toEqual({ open: 1, openUntil: new Date(kept.expiresAt).toISOString() });
    expect(await claimBridge(kept, TX)).toBe("claimed");
    // Submitted: the backend has it, and a restart no longer strands it.
    await markHandedOver(kept, "submitted");
    expect(await openBridges()).toEqual({ open: 0, openUntil: null });
    expect(await getBridge(kept.bridgeId)).toMatchObject({ ...entry, handedOver: "submitted", submittedAt: NOW });
  });

  it("refuses a key at its cap of builds not yet sent, before anything is built, and frees one once sent", async () => {
    const kept = await builds(1_000, () => asKey("full", () => putBridge(entry)));
    const refused = await refusal(asKey("full", () => checkBridgeRoom()));
    expect(refused.code).toBe("RATE_LIMITED");
    // Room comes back when the first one, never sent nor tracked, passes its 5-minute sign-by.
    expect(refused.details?.retryAfterSec).toBe(5 * 60);
    // Another key still has room.
    await expect(asKey("other", () => checkBridgeRoom())).resolves.toBeUndefined();
    const [first] = kept as [PreparedBridge];
    expect(await claimBridge(first, TX)).toBe("claimed");
    await expect(asKey("full", () => checkBridgeRoom())).resolves.toBeUndefined();
    // Sent but not yet handed over, it still counts as one a restart would strand.
    expect((await openBridges()).open).toBe(1_000);
    await markHandedOver(first, "row");
    expect((await openBridges()).open).toBe(999);
  }, 30_000);

  it("refuses a client at its cap of open builds whatever keys it sends, and no other client", async () => {
    await builds(100, i => asClient("busy", `sodax_key${i}`, () => putBridge(entry)));
    const refused = await refusal(asClient("busy", "sodax_fresh", () => checkBridgeRoom()));
    expect(refused).toMatchObject({ code: "RATE_LIMITED", message: "This client has too many open bridges." });
    await expect(asClient("other", "sodax_fresh", () => checkBridgeRoom())).resolves.toBeUndefined();
    // Over stdio there's no client to count.
    await expect(asKey("sodax_fresh", () => checkBridgeRoom())).resolves.toBeUndefined();
    vi.setSystemTime(NOW + 40 * MINUTE);
    await expect(asClient("busy", "sodax_fresh", () => checkBridgeRoom())).resolves.toBeUndefined();
  });

  it("makes room when full by dropping the unsent build that passed its sign window first, never a sent one", async () => {
    const sent = await asClient("c-sent", "sodax_k0", () => putBridge(entry));
    const unsent = await asClient("c-unsent", "sodax_k1", () => putBridge(entry));
    // The rest a moment younger, so the one that frees first is known.
    vi.setSystemTime(NOW + 1);
    await builds(9_998, i => asClient(`c${i}`, `sodax_k${i % 20}`, () => putBridge(entry)));
    expect(await claimBridge(sent, TX)).toBe("claimed");
    // A sent build is kept apart from the unsent ones it no longer counts among: one more fills them.
    await asClient("c-extra", "sodax_k0", () => putBridge(entry));
    // Every build still signable: nothing gives way.
    const full = await refusal(asClient("late", "sodax_late", () => checkBridgeRoom()));
    expect(full).toMatchObject({ message: "This server holds too many open bridges right now." });
    vi.setSystemTime(NOW + 11 * MINUTE);
    await asClient("late", "sodax_late", () => putBridge(entry));
    expect(await getBridge(sent.bridgeId)).toBeDefined();
    expect(await getBridge(unsent.bridgeId)).toBeUndefined();
  }, 60_000);

  it("gives a capped key's room to the unheld build that frees first, and a held one once its hold ends", async () => {
    const tracked = await asKey("busy", () => putBridge(entry));
    const untracked = await asKey("busy", () => putBridge(entry));
    vi.setSystemTime(NOW + 4 * MINUTE);
    await holdBridge(tracked);
    vi.setSystemTime(NOW + 4.5 * MINUTE);
    const [next] = (await builds(998, () => asKey("busy", () => putBridge(entry)))) as [PreparedBridge];
    vi.setSystemTime(NOW + 5 * MINUTE);
    const fresh = await asKey("busy", () => putBridge(entry));
    expect(await getBridge(fresh.bridgeId)).toBeDefined();
    expect(await getBridge(untracked.bridgeId)).toBeUndefined();
    expect(await getBridge(tracked.bridgeId)).toBeDefined();
    // A track call holds it 5 minutes, not for good: once the hold ends, it gives way as an unsent one.
    vi.setSystemTime(NOW + 9 * MINUTE);
    await asKey("busy", () => putBridge(entry));
    expect(await getBridge(tracked.bridgeId)).toBeUndefined();
    expect(await getBridge(next.bridgeId)).toBeDefined();
  }, 30_000);

  it("keeps a build a day once its deposit is checked, counting it open until the deposit is handed over", async () => {
    const build = await asKey("claiming", () => putBridge(entry));
    expect(await claimBridge(build, TX)).toBe("claimed");
    expect(await claimBridge({ ...build }, `0x${"b".repeat(64)}`)).toBe("taken");
    // Sent, not yet submitted: a restart would strand it.
    expect((await openBridges()).open).toBe(1);
    vi.setSystemTime(NOW + 23 * HOUR);
    expect((await getBridge(build.bridgeId))?.depositTxHash).toBe(TX);
    await markHandedOver(build, "row");
    expect((await openBridges()).open).toBe(0);
    vi.setSystemTime(NOW + 25 * HOUR);
    expect(await getBridge(build.bridgeId)).toBeUndefined();
  });

  it("gives a full store of checked deposits the oldest one handed over, and keeps one not handed over past it", async () => {
    let deposits = 0;
    const claimedOne = async () => {
      const build = await asKey("busy", () => putBridge(entry));
      await claimBridge(build, `0x${(deposits++).toString(16).padStart(64, "0")}`);
      return build;
    };
    // Claimed in order, a moment apart, so their age is known.
    const ordered: PreparedBridge[] = [];
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(NOW + i);
      ordered.push(await claimedOne());
    }
    vi.setSystemTime(NOW + 3);
    await builds(9_997, claimedOne);
    const [first, second, third] = ordered as [PreparedBridge, PreparedBridge, PreparedBridge];
    // None handed over: only its build submits a deposit, so each stays, past the cap.
    const over = await claimedOne();
    expect((await openBridges()).open).toBe(10_001);
    await markHandedOver(second, "row");
    const last = await claimedOne();
    expect(await getBridge(second.bridgeId)).toBeUndefined();
    for (const kept of [first, third, over, last]) expect(await getBridge(kept.bridgeId)).toBeDefined();
  }, 120_000);

  it("drops a build once it expires, and its room with it", async () => {
    const { bridgeId } = await asKey("expiring", () => putBridge(entry));
    expect((await openBridges()).open).toBe(1);
    vi.setSystemTime(NOW + 40 * MINUTE);
    expect(await getBridge(bridgeId)).toBeUndefined();
    expect((await openBridges()).open).toBe(0);
  });

  it("says a restart loses the open builds in memory, and nothing in Redis, which keeps them", async () => {
    await asKey("deploy", () => putBridge(entry));
    await openBridges();
    expect(bridgesLostOnRestart()).toBe(
      kind === "memory"
        ? '1 open bridge(s) lost. A deposit made from one alerts as "Bridge deposit without its build"'
        : undefined,
    );
  });
});

describe.each(REDIS_URLS)("prepared bridges in Redis, across servers", url => {
  it("keeps a build, its claim and its hand-over across a restart", async () => {
    const prefix = `test:${randomUUID()}:`;
    const before = connectRedisBridgeStore(url, prefix);
    await vi.waitFor(() => before.open(Date.now()), { timeout: 5_000, interval: 50 });
    useBridgeStore(before);
    const kept = await asKey("restart", () => putBridge(entry));
    await claimBridge(kept, TX);
    await markHandedOver(kept, "submitted");
    await before.close();

    const after = connectRedisBridgeStore(url, prefix);
    await vi.waitFor(() => after.open(Date.now()), { timeout: 5_000, interval: 50 });
    useBridgeStore(after);
    expect(await getBridge(kept.bridgeId)).toEqual({ ...kept, depositTxHash: TX, handedOver: "submitted" });
    await after.clear();
    await after.close();
    useBridgeStore(new MemoryBridgeStore());
  });
});
