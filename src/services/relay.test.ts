import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SODAX_RELAY_BASE_URL } from "../constants.js";
import { BadResponseError, fetchJsonOrNull } from "./http.js";
import { getRelayTransactionPackets, relayPackets, submitRelayTx } from "./relay.js";
import { runWithRequestContext } from "./requestContext.js";
import { NOT_FOUND, answerRelay } from "./shared/__fixtures__/relay.js";

vi.mock("./http.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./http.js")>()),
  fetchJsonOrNull: vi.fn(),
}));

type FetchSpy = MockInstance<typeof fetch>;

let fetchSpy: FetchSpy;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => {
  fetchSpy.mockRestore();
});

const params = { chain_id: "146", tx_hash: "0xabc" };

describe("relay client", () => {
  it("posts to the SODAX API relay route without the caller's key", async () => {
    fetchSpy.mockResolvedValueOnce(new Response('{"success":true,"message":"Transaction registered"}'));
    await runWithRequestContext({ apiKey: "sodax_k1" }, () => submitRelayTx(params));
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("https://api.sodax.com/v1/relay/"); // literal on purpose: pins the public host
    expect((init as RequestInit).headers).not.toHaveProperty("x-api-key");
  });

  it("still returns the relay's 404 body", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response('{"success":false,"message":"requested packet not found"}', { status: 404 }),
    );
    await expect(getRelayTransactionPackets(params)).resolves.toEqual({
      success: false,
      message: "requested packet not found",
    });
  });

  it("treats a body that isn't a relay answer (the edge's 429) as an error", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response('{"ok":false,"error":"rate_limited"}', { status: 429, headers: { "Retry-After": "10" } }),
    );
    await expect(submitRelayTx(params)).rejects.toThrow("HTTP 429, retry after 10s");
  });

  it("keeps a timeout while the body is read a timeout, not a bad body", async () => {
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const stalled = new ReadableStream({
      start(controller) {
        controller.error(timeout);
      },
    });
    fetchSpy.mockResolvedValueOnce(new Response(stalled, { status: 200 }));
    const error = await submitRelayTx(params).catch(e => e);
    expect(error.cause).toBe(timeout);
  });

  it("names a 2xx body that isn't a relay answer a bad response, not an HTTP failure", async () => {
    fetchSpy.mockResolvedValueOnce(new Response("{}", { status: 200 }));
    const error = await submitRelayTx(params).catch(e => e);
    expect(error.message).toBe("Failed to submit relay tx: HTTP 200");
    expect(error.cause).toBeInstanceOf(BadResponseError);
  });
});

describe("relayPackets", () => {
  const HUB_TX = `0x${"1".repeat(64)}`;

  beforeEach(() => {
    vi.mocked(fetchJsonOrNull).mockReset();
    answerRelay(() => NOT_FOUND);
  });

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
