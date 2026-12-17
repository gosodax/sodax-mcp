import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SODAX_RELAY_BASE_URL } from "../constants.js";
import { BadResponseError } from "./http.js";
import { getRelayTransactionPackets, relayPackets, submitRelayTx } from "./relay.js";
import { runWithRequestContext } from "./requestContext.js";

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
  const NOT_FOUND = () => new Response('{"success":false,"message":"requested packet not found"}', { status: 404 });
  const answer = (body: unknown) => fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify(body)));

  it("posts get_transaction_packets to the relay with an 8 s bound", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    fetchSpy.mockResolvedValueOnce(NOT_FOUND());
    await relayPackets("146", HUB_TX);
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe(`${SODAX_RELAY_BASE_URL}/`);
    expect(init).toMatchObject({ method: "POST" });
    expect(JSON.parse(String(init?.body))).toEqual({
      action: "get_transaction_packets",
      params: { chain_id: "146", tx_hash: HUB_TX },
    });
    expect(timeout).toHaveBeenCalledWith(8_000);
    timeout.mockRestore();
  });

  it("reads the relay's 404 as no packets, and a list as its packets, chain ids as text", async () => {
    fetchSpy.mockResolvedValueOnce(NOT_FOUND());
    expect(await relayPackets("146", HUB_TX)).toEqual([]);
    answer({ success: true, data: [{ dst_chain_id: 30, status: "executed", dst_tx_hash: "a b" }] });
    expect(await relayPackets("146", HUB_TX)).toEqual([{ dst_chain_id: "30", status: "executed" }]);
  });

  it.each<[string, () => Response | Promise<never>]>([
    ["a refusal", () => new Response('{"success":false,"message":"unsupported chain_id: 1"}')],
    ["packets that aren't a list", () => new Response('{"success":true,"data":null}')],
    ["a packet with no status", () => new Response('{"success":true,"data":[{"dst_chain_id":30}]}')],
    ["a 204", () => new Response(null, { status: 204 })],
    ["an empty body", () => new Response(" \n")],
    ["a JSON null", () => new Response("null")],
    ["a 502", () => new Response("bad gateway at relay.example", { status: 502 })],
    ["a dropped connection", () => Promise.reject(new TypeError("fetch failed: relay.example"))],
  ])("is UPSTREAM_UNAVAILABLE on %s, carrying none of the relay's text", async (_name, reply) => {
    fetchSpy.mockImplementationOnce(async () => reply());
    const error = await relayPackets("146", HUB_TX).catch(e => e);
    expect(error).toMatchObject({ code: "UPSTREAM_UNAVAILABLE", retryable: true });
    expect(error.message).not.toMatch(/relay\.example|unsupported/);
  });
});
