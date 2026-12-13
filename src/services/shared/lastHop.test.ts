import { beforeEach, describe, expect, it, vi } from "vitest";
import { SODAX_RELAY_BASE_URL } from "../../constants.js";
import { fetchJsonOrNull } from "../http.js";
import { initSodax } from "../sodax.js";
import { NOT_FOUND, answerRelay, relayReads } from "./__fixtures__/relay.js";
import { LAST_HOP_UNREAD_MS, LAST_HOP_WAIT_MS, arrival, clearLastHopMemo, relayPackets } from "./lastHop.js";
import type { FollowState } from "./states.js";

vi.mock("../http.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../http.js")>()),
  fetchJsonOrNull: vi.fn(),
}));

await initSodax();

const NOW = Date.parse("2026-12-01T12:00:00Z");
const HUB_TX = `0x${"1".repeat(64)}`;
const DST_TX = `0x${"2".repeat(64)}`;
const TO_BASE = { dstChainKey: "0x2105.base" };
const ON_ITS_WAY: FollowState = { status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX };
// The hub's packet to a chain by its relay id (Base is 30).
const packet = (dst_chain_id: number, status = "executed") => ({
  success: true,
  data: [{ dst_chain_id, status, dst_tx_hash: DST_TX }],
});

beforeEach(() => {
  clearLastHopMemo();
  vi.mocked(fetchJsonOrNull).mockReset();
  answerRelay(() => NOT_FOUND);
});

describe("arrival", () => {
  it("is confirmed by the hub transaction's executed packet to the payout chain", async () => {
    answerRelay(() => packet(30));
    expect(await arrival(TO_BASE, ON_ITS_WAY, NOW)).toEqual({ ...ON_ITS_WAY, arrival: "confirmed", dstTxHash: DST_TX });
    expect(relayReads()).toEqual([{ chain_id: "146", tx_hash: HUB_TX }]);
  });

  it("is asked again for three minutes from the first look at that hub transaction, then left as it is", async () => {
    answerRelay(() => packet(30, "executing"));
    expect(await arrival(TO_BASE, ON_ITS_WAY, NOW)).toEqual({ ...ON_ITS_WAY, retryAfterSec: 15 });
    expect(await arrival(TO_BASE, ON_ITS_WAY, NOW + LAST_HOP_WAIT_MS - 1)).toHaveProperty("retryAfterSec");
    expect(await arrival(TO_BASE, ON_ITS_WAY, NOW + LAST_HOP_WAIT_MS)).toEqual(ON_ITS_WAY);
    // Another hub transaction's wait is its own: a second deposit under one record.
    const other: FollowState = { ...ON_ITS_WAY, hubTxHash: `0x${"3".repeat(64)}` };
    expect(await arrival(TO_BASE, other, NOW + LAST_HOP_WAIT_MS)).toHaveProperty("retryAfterSec");
  });

  it("waits longer for a relay that can't be read, up to its own ceiling, then says it can't be read", async () => {
    answerRelay(() => {
      throw new Error("down");
    });
    expect(await arrival(TO_BASE, ON_ITS_WAY, NOW)).toEqual({ ...ON_ITS_WAY, retryAfterSec: 15 });
    expect(await arrival(TO_BASE, ON_ITS_WAY, NOW + LAST_HOP_UNREAD_MS - 1)).toHaveProperty("retryAfterSec");
    // Then said as unread, with the hub transaction, never as a payout the relay showed and didn't deliver.
    await expect(arrival(TO_BASE, ON_ITS_WAY, NOW + LAST_HOP_UNREAD_MS)).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      retryable: true,
      message: expect.stringContaining(HUB_TX),
    });
    // A read that answers is held to the shorter wait, from the same first call.
    answerRelay(() => packet(30, "executing"));
    expect(await arrival(TO_BASE, ON_ITS_WAY, NOW + LAST_HOP_WAIT_MS)).toEqual(ON_ITS_WAY);
  });

  it.each<[string, { dstChainKey: string }, FollowState]>([
    ["a payout on the hub", { dstChainKey: "sonic" }, ON_ITS_WAY],
    ["a chain whose packet is executed on send", { dstChainKey: "injective-1" }, ON_ITS_WAY],
    ["a chain the relay has no id for", { dstChainKey: "nowhere" }, ON_ITS_WAY],
    ["an arrival already confirmed", TO_BASE, { ...ON_ITS_WAY, arrival: "confirmed" }],
    ["a delivery with no hub transaction", TO_BASE, { status: "delivered", arrival: "final_hop" }],
    ["a state that isn't delivered", TO_BASE, { status: "in_progress", stage: "relaying", retryAfterSec: 15 }],
  ])("asks the relay nothing for %s", async (_name, paidOut, state) => {
    expect(await arrival(paidOut, state, NOW)).toBe(state);
    expect(relayReads()).toEqual([]);
  });
});

describe("relayPackets", () => {
  it("posts get_transaction_packets to the relay with an 8 s bound", async () => {
    await relayPackets("146", HUB_TX);
    expect(fetchJsonOrNull).toHaveBeenCalledWith(`${SODAX_RELAY_BASE_URL}/`, {
      method: "POST",
      body: { action: "get_transaction_packets", params: { chain_id: "146", tx_hash: HUB_TX } },
      timeout: 8_000,
    });
  });

  it("reads the relay's 404 as no packets, and a list as its packets, chain ids as text", async () => {
    expect(await relayPackets("146", HUB_TX)).toEqual([]);
    answerRelay(() => ({ success: true, data: [{ dst_chain_id: 30, status: "executed", dst_tx_hash: "a b" }] }));
    expect(await relayPackets("146", HUB_TX)).toEqual([{ dst_chain_id: "30", status: "executed" }]);
  });

  it.each<[string, () => unknown]>([
    ["a refusal", () => ({ success: false, message: "unsupported chain_id: 1" })],
    ["packets that aren't a list", () => ({ success: true, data: null })],
    ["a packet with no status", () => ({ success: true, data: [{ dst_chain_id: 30 }] })],
    [
      "a read that fails",
      () => {
        throw new Error("HTTP 502 for https://relay.example");
      },
    ],
  ])("is UPSTREAM_UNAVAILABLE on %s, carrying none of the relay's text", async (_name, answer) => {
    answerRelay(answer);
    const error = await relayPackets("146", HUB_TX).catch(e => e);
    expect(error).toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
    expect(error.message).not.toMatch(/relay\.example|unsupported/);
  });
});
