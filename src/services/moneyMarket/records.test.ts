import { beforeEach, describe, expect, it, vi } from "vitest";
import { runWithRequestContext } from "../requestContext.js";
import { LAST_ANSWER_MS, MemoryRecordBackend } from "../shared/recordStore.js";
import { MM_KEEP_MS, MM_WAIT_MS, SIGN_WINDOW_MS, SIGN_WINDOW_TEXT, mmRecords } from "./records.js";
import type { MmRecord } from "./types.js";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const asKey = <T>(apiKey: string, fn: () => T) => runWithRequestContext({ apiKey }, fn);

const BORROW: Omit<MmRecord, "id" | "keyHash" | "expiresAt"> = {
  action: "borrow",
  srcChainKey: "0xa4b1.arbitrum",
  srcAddress: `0x${"1".repeat(40)}`,
  hubWallet: `0x${"4".repeat(40)}`,
  token: `0x${"5".repeat(40)}`,
  reserve: `0x${"6".repeat(40)}`,
  amount: "1000000",
  relayData: { address: `0x${"4".repeat(40)}`, payload: "0x1234" },
  dstChainKey: "0x2105.base",
  dstAddress: `0x${"1".repeat(40)}`,
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mmRecords.use(new MemoryRecordBackend());
  return () => vi.useRealTimers();
});

describe("mmRecords", () => {
  it("gives a record back whole to the key that kept it", async () => {
    const kept = await asKey("sodax_a", () => mmRecords.put(BORROW, NOW + MM_KEEP_MS));
    expect(kept).toMatchObject({ ...BORROW, expiresAt: NOW + MM_KEEP_MS });
    expect(await asKey("sodax_a", () => mmRecords.get(kept.id))).toEqual(kept);
  });

  it("answers key_mismatch to another key, and nothing for an id it never kept", async () => {
    const { id } = await asKey("sodax_a", () => mmRecords.put(BORROW, NOW + MM_KEEP_MS));
    expect(await asKey("sodax_b", () => mmRecords.get(id))).toBe("key_mismatch");
    expect(await asKey("sodax_a", () => mmRecords.get("00000000-0000-4000-8000-000000000000"))).toBeUndefined();
  });

  it("keeps a record until its keep time, and no longer", async () => {
    const { id } = await asKey("sodax_a", () => mmRecords.put(BORROW, NOW + MM_KEEP_MS));
    vi.setSystemTime(NOW + MM_KEEP_MS - 1);
    expect(await asKey("sodax_a", () => mmRecords.get(id))).toMatchObject({ id });
    vi.setSystemTime(NOW + MM_KEEP_MS);
    expect(await asKey("sodax_a", () => mmRecords.get(id))).toBeUndefined();
  });

  // Signed at the end of the window, sent at the end of the grace: still followed for the whole wait.
  it("signs for five minutes and keeps a build past the whole wait of one sent at the last moment", () => {
    expect(SIGN_WINDOW_MS).toBe(5 * 60_000);
    expect(SIGN_WINDOW_TEXT).toBe("5 minutes");
    expect(MM_WAIT_MS).toBe(45 * 60_000);
    expect(MM_KEEP_MS).toBe(SIGN_WINDOW_MS + 30 * 60_000 + MM_WAIT_MS + LAST_ANSWER_MS);
  });
});
