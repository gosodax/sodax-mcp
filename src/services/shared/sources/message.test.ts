import { readFileSync } from "node:fs";
import { spokeChainConfig } from "@sodax/types";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { buildMessage, cancelPayload, initSodax } from "../../sodax.js";
import builds from "../__fixtures__/non-evm-builds.json" with { type: "json" };
import { sourceOf } from "../intent/records.js";
import type { BuiltIntent } from "../intent/types.js";
import { HUB_RELAY_ID, decodeSendMessage } from "../sourceTx.js";
import type { HubMessage } from "./types.js";

// The SDK builds each message for real; a test swaps in another build to see it refused.
vi.mock("../../sodax.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../sodax.js")>();
  return { ...actual, buildMessage: vi.fn(actual.buildMessage) };
});

const { intent }: BuiltIntent = JSON.parse(
  readFileSync(new URL("../__fixtures__/built-intent-eth.json", import.meta.url), "utf8"),
);
// A hub-wallet payload as the SDK encodes one, once it's set up.
let PAYLOAD: string;
let withdraw: HubMessage<"withdraw">;

beforeAll(async () => {
  await initSodax();
  PAYLOAD = cancelPayload(intent) as string;
  withdraw = { kind: "withdraw", sender: intent.srcAddress, hubWallet: intent.creator, payload: PAYLOAD };
});

const send = (chainKey: string, message: HubMessage = withdraw) => {
  const source = sourceOf({ srcChainKey: chainKey });
  return source.adapter.message(source, message);
};

describe("a message to the user's hub wallet", () => {
  it("from an EVM spoke, is the connection's sendMessage carrying the payload to that hub wallet", async () => {
    const step = await send("0xa4b1.arbitrum");
    expect(step).toMatchObject({ kind: "withdraw", chainId: 42161 });
    if (!("chainId" in step)) throw new Error("not an EVM step");
    expect(step.tx.to.toLowerCase()).toBe(spokeChainConfig["0xa4b1.arbitrum"].addresses.connection.toLowerCase());
    expect(step.tx.value).toBe("0x0");
    const message = decodeSendMessage(step.tx.data);
    expect(message?.dstChainId).toBe(HUB_RELAY_ID);
    expect(message?.dstAddress.toLowerCase()).toBe(intent.creator.toLowerCase());
    expect(message?.payload.toLowerCase()).toBe(PAYLOAD.toLowerCase());
  });

  it("from the hub, is the sender's wallet router running the payload's calls", async () => {
    const step = await send("sonic", { ...withdraw, kind: "cancel" });
    expect(step).toMatchObject({ kind: "cancel", chainId: 146 });
    if (!("chainId" in step)) throw new Error("not an EVM step");
    expect(step.tx.to.toLowerCase()).toBe(spokeChainConfig.sonic.addresses.walletRouter.toLowerCase());
    expect(step.tx.data.toLowerCase()).toBe(`0x65a3b0a5${PAYLOAD.slice(2)}`.toLowerCase());
  });

  it.each<[string, Record<string, unknown>]>([
    ["another connection", { to: `0x${"7".repeat(40)}` }],
    ["another sender", { from: `0x${"7".repeat(40)}` }],
    ["value", { value: 1n }],
  ])("from an EVM spoke, refuses a build with %s as this server's fault", async (_, change) => {
    const built = await buildMessage({ srcChainKey: "0xa4b1.arbitrum", ...withdraw });
    vi.mocked(buildMessage).mockResolvedValueOnce({ ...(built as object), ...change });
    await expect(send("0xa4b1.arbitrum")).rejects.toMatchObject({ code: "INTERNAL", retryable: false });
  });

  it.each<[string, Record<string, unknown>]>([
    ["another router", { to: `0x${"7".repeat(40)}` }],
    ["another sender", { from: `0x${"7".repeat(40)}` }],
    ["value", { value: 1n }],
  ])("from the hub, refuses a build with %s as this server's fault", async (_, change) => {
    const built = await buildMessage({ srcChainKey: "sonic", ...withdraw });
    vi.mocked(buildMessage).mockResolvedValueOnce({ ...(built as object), ...change });
    await expect(send("sonic")).rejects.toMatchObject({ code: "INTERNAL", retryable: false });
  });

  it("from the hub, refuses a payload that isn't a list of calls, which the SDK can't route", async () => {
    await expect(send("sonic", { ...withdraw, payload: "0x1234" })).rejects.toMatchObject({ code: "INTERNAL" });
  });

  it("from Solana, calls the packaged connection only", async () => {
    vi.mocked(buildMessage).mockResolvedValueOnce(builds.solana.cancel);
    await expect(send("solana")).resolves.toMatchObject({ kind: "withdraw", chainType: "SOLANA" });
    vi.mocked(buildMessage).mockResolvedValueOnce(builds.solana.deposit);
    await expect(send("solana")).rejects.toMatchObject({ code: "SWAP_MISMATCH" });
  });

  it("from a non-EVM spoke whose build fails, is CHAIN_UNAVAILABLE", async () => {
    vi.mocked(buildMessage).mockRejectedValueOnce(new Error("rpc down"));
    await expect(send("solana")).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE" });
  });
});
