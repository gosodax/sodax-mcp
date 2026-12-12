import { readFileSync } from "node:fs";
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SODAX_LEVERAGE_BASE_URL, SODAX_SWAPS_BASE_URL } from "../../../constants.js";
import { getSolvedPacket, submitTx } from "./api.js";
import type { BuiltIntent } from "./types.js";

const BUILT: BuiltIntent = JSON.parse(
  readFileSync(new URL("../__fixtures__/built-intent-eth.json", import.meta.url), "utf8"),
);
const TX = `0x${"a".repeat(64)}`;
const FILL = `0x${"2".repeat(64)}`;

let fetchSpy: MockInstance<typeof fetch>;
const answer = (body: unknown, status = 200) =>
  fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
function sent(): { url: string; body: unknown } {
  const [input, init] = fetchSpy.mock.calls[0] ?? [];
  return { url: String(input), body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined };
}

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch");
});
afterEach(() => vi.restoreAllMocks());

describe("getSolvedPacket", () => {
  const DST = "0x2105.base";
  const bodies = () =>
    fetchSpy.mock.calls.map(([, init]) => (typeof init?.body === "string" ? JSON.parse(init.body) : undefined));

  it("asks again under the destination's chain key when the service refuses the hub's", async () => {
    answer({ message: "sonic is the hub", statusCode: 400 }, 400);
    answer({ status: "executed", dstChainId: 30, dstTxHash: "0xdd", srcTxHash: FILL });
    expect(await getSolvedPacket(SODAX_SWAPS_BASE_URL, FILL, DST)).toMatchObject({ dstTxHash: "0xdd" });
    expect(bodies()).toEqual([
      { chainId: "sonic", fillTxHash: FILL, timeout: 8000 },
      { chainId: DST, fillTxHash: FILL, timeout: 8000 },
    ]);
  });

  it("refuses when the destination's chain key is refused too: one fill paid that chain out twice", async () => {
    answer({ message: "sonic is the hub", statusCode: 400 }, 400);
    answer({ message: "more than one payout", statusCode: 422 }, 422);
    await expect(getSolvedPacket(SODAX_SWAPS_BASE_URL, FILL, DST)).rejects.toMatchObject({ code: "SWAP_REJECTED" });
  });

  it("doesn't ask under the destination's key after a wait that ran out", async () => {
    answer({ message: "RELAY_TIMEOUT" }, 504);
    await expect(getSolvedPacket(SODAX_SWAPS_BASE_URL, FILL, DST)).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("asks for the fill's packet under the hub's chain key, with a wait shorter than its own timeout", async () => {
    answer({ status: "executed", dstChainId: 30, dstTxHash: "0xdd", srcTxHash: FILL });
    expect(await getSolvedPacket(SODAX_SWAPS_BASE_URL, FILL, DST)).toEqual({
      status: "executed",
      dstChainId: 30,
      dstTxHash: "0xdd",
    });
    expect(sent()).toEqual({
      url: `${SODAX_SWAPS_BASE_URL}/intents/packet`,
      body: { chainId: "sonic", fillTxHash: FILL, timeout: 8000 },
    });
  });

  it.each([
    ["a packet not executed yet", { status: "executing", dstChainId: 30, dstTxHash: "0xdd" }, 200],
    ["a packet without its destination transaction", { status: "executed", dstChainId: 30 }, 200],
    ["a wait that ran out", { message: "RELAY_TIMEOUT" }, 504],
  ])("fails for %s", async (_name, body, status) => {
    answer(body, status);
    await expect(getSolvedPacket(SODAX_SWAPS_BASE_URL, FILL, DST)).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
    });
  });
});

describe("submitTx", () => {
  const submit = () =>
    submitTx(SODAX_SWAPS_BASE_URL, {
      txHash: TX,
      srcChainKey: "0xa4b1.arbitrum",
      walletAddress: BUILT.intent.srcAddress,
      intent: BUILT.intent,
      relayData: BUILT.relayData.payload,
    });

  it("refuses for good a transaction the service holds with other swap data", async () => {
    answer({ message: "already submitted with a different payload" }, 409);
    await expect(submit()).rejects.toMatchObject({
      code: "SWAP_REJECTED",
      retryable: false,
      details: { reason: "submitted_differently" },
    });
  });

  it("refuses for good a swap the service turns down, and lets an outage be retried", async () => {
    answer({ message: "Intent deadline has already passed" }, 400);
    await expect(submit()).rejects.toMatchObject({ code: "SWAP_REJECTED", retryable: false });
    fetchSpy.mockReset();
    answer({ message: "down" }, 503);
    await expect(submit()).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
  });

  it("sends a vault swap's operation under the leverage-yield API, and a swap's body as it was", async () => {
    const body = { txHash: TX, srcChainKey: "0xa4b1.arbitrum", walletAddress: BUILT.intent.srcAddress };
    const sentBody = { ...body, intent: BUILT.intent, relayData: BUILT.relayData.payload };
    answer({ success: true, data: { status: "inserted", message: "ok" } });
    await submit();
    expect(sent()).toEqual({ url: `${SODAX_SWAPS_BASE_URL}/submit-tx`, body: sentBody });
    fetchSpy.mockReset();
    answer({ success: true, data: { status: "inserted", message: "ok" } });
    await submitTx(SODAX_LEVERAGE_BASE_URL, { ...sentBody, operation: "withdraw" });
    expect(sent()).toEqual({
      url: `${SODAX_LEVERAGE_BASE_URL}/submit-tx`,
      body: { ...sentBody, operation: "withdraw" },
    });
  });
});
