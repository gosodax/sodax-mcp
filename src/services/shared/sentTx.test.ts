import { IntentCreatedEventAbi, IntentsAbi } from "@sodax/sdk";
import { decodeAbiParameters, getAbiItem, parseAbiParameters, toEventSelector } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type EvmReceipt, getEvmReceipt, initSodax, isTxKnown } from "../sodax.js";
import { DEPOSIT_RECEIPT, DEPOSIT_TX } from "./__fixtures__/deposit.js";
import { toChain } from "./resolver.js";
import { INTENT_CANCELLED_TOPIC, INTENT_CREATED_TOPIC, MESSAGE_TOPIC, checkSent } from "./sentTx.js";
import { pinnedSourceOf } from "./sources/index.js";
import type { Source } from "./sources/types.js";

vi.mock("../sodax.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../sodax.js")>()),
  getEvmReceipt: vi.fn(),
  isTxKnown: vi.fn(),
}));

await initSodax();

const TX = `0x${"a".repeat(64)}`;
const OTHER = `0x${"9".repeat(40)}`;
const APPROVAL_TOPIC = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";

function sourceOn(chainKey: string): Source {
  const source = pinnedSourceOf(chainKey);
  if (!source) throw new Error(`${chainKey} is no source`);
  return { ...source, chain: toChain(chainKey) };
}
const ARBITRUM = sourceOn("0xa4b1.arbitrum");
const SONIC = sourceOn("sonic");
const connection = ARBITRUM.kind === "spoke" ? ARBITRUM.connection : "";

const receipt = (logs: [address: string, topic: string][], reverted = false): EvmReceipt => ({
  reverted,
  logs: logs.map(([address, topic]) => ({ address, topics: [topic], data: "0x" })),
});
const mined = (logs: [string, string][], reverted = false) =>
  vi.mocked(getEvmReceipt).mockResolvedValue(receipt(logs, reverted));

beforeEach(() => {
  vi.mocked(getEvmReceipt).mockResolvedValue(null);
  vi.mocked(isTxKnown).mockResolvedValue(false);
});

describe("the events checkSent goes by", () => {
  it("are the SDK's own: its intents contract's, and a connection's Message", () => {
    expect(INTENT_CREATED_TOPIC).toBe(toEventSelector(IntentCreatedEventAbi));
    expect(INTENT_CANCELLED_TOPIC).toBe(toEventSelector(getAbiItem({ abi: IntentsAbi, name: "IntentCancelled" })));
    // The SDK's connection ABI has no events: the signature, and the recorded deposit's own log.
    expect(MESSAGE_TOPIC).toBe(toEventSelector("Message(uint256,bytes,uint256,uint256,bytes,bytes)"));
    expect(DEPOSIT_RECEIPT.logs[0].topics[0]).toBe(MESSAGE_TOPIC);
  });

  it("finds a real deposit's relay payload in its own Message, and no other payload", async () => {
    const [, , , , , payload] = decodeAbiParameters(
      parseAbiParameters("uint256, bytes, uint256, uint256, bytes, bytes"),
      DEPOSIT_RECEIPT.logs[0].data as `0x${string}`,
    );
    vi.mocked(getEvmReceipt).mockResolvedValue(DEPOSIT_RECEIPT);
    expect(await checkSent(ARBITRUM, DEPOSIT_TX, "swap", payload)).toBe("ok");
    expect(await checkSent(ARBITRUM, DEPOSIT_TX, "swap", `0x${"ab".repeat(64)}`)).toBe("other");
  });
});

describe("checkSent", () => {
  it("reads nothing for a chain that isn't EVM", async () => {
    expect(await checkSent(sourceOn("solana"), "sig", "swap")).toBe("ok");
    expect(getEvmReceipt).not.toHaveBeenCalled();
  });

  it("tells a transaction its node has from one it doesn't know", async () => {
    expect(await checkSent(ARBITRUM, TX, "swap")).toBe("unseen");
    vi.mocked(isTxKnown).mockResolvedValue(true);
    expect(await checkSent(ARBITRUM, TX, "swap")).toBe("not_mined");
  });

  it("refuses a reverted transaction whatever it logged", async () => {
    mined([[connection, MESSAGE_TOPIC]], true);
    expect(await checkSent(ARBITRUM, TX, "swap")).toBe("reverted");
  });

  it.each(["swap", "bridge", "cancel"] as const)("takes a spoke's %s by its connection's Message", async kind => {
    mined([[connection, MESSAGE_TOPIC]]);
    expect(await checkSent(ARBITRUM, TX, kind)).toBe("ok");
    expect(await checkSent(ARBITRUM, TX.toUpperCase().replace("0X", "0x"), kind)).toBe("ok");
  });

  it("refuses an approve, and a Message another contract logged", async () => {
    mined([[OTHER, APPROVAL_TOPIC]]);
    expect(await checkSent(ARBITRUM, TX, "swap")).toBe("no_log");
    mined([[OTHER, MESSAGE_TOPIC]]);
    expect(await checkSent(ARBITRUM, TX, "bridge")).toBe("no_log");
  });

  it("takes a hub swap by the intents contract's IntentCreated, a hub cancel by its IntentCancelled", async () => {
    mined([[SONIC.swapContract, INTENT_CREATED_TOPIC]]);
    expect(await checkSent(SONIC, TX, "swap")).toBe("ok");
    expect(await checkSent(SONIC, TX, "cancel")).toBe("no_log");
    mined([[SONIC.swapContract, INTENT_CANCELLED_TOPIC]]);
    expect(await checkSent(SONIC, TX, "cancel")).toBe("ok");
    expect(await checkSent(SONIC, TX, "swap")).toBe("no_log");
    mined([[OTHER, INTENT_CREATED_TOPIC]]);
    expect(await checkSent(SONIC, TX, "swap")).toBe("no_log");
  });

  it("takes a hub bridge by any Message, since the SDK's config names no hub connection", async () => {
    mined([[OTHER, MESSAGE_TOPIC]]);
    expect(await checkSent(SONIC, TX, "bridge")).toBe("ok");
    mined([[SONIC.swapContract, APPROVAL_TOPIC]]);
    expect(await checkSent(SONIC, TX, "bridge")).toBe("no_log");
  });

  describe("with what this record's own transaction must carry", () => {
    const withData = (address: string, topic: string, data: string): EvmReceipt => ({
      reverted: false,
      logs: [{ address, topics: [topic], data }],
    });
    const PAYLOAD = "0xAbCd1234";

    it("tells this record's deposit or cancel from another one's on a spoke", async () => {
      vi.mocked(getEvmReceipt).mockResolvedValue(withData(connection, MESSAGE_TOPIC, "0x00ffabcd123400"));
      expect(await checkSent(ARBITRUM, TX, "swap", PAYLOAD)).toBe("ok");
      expect(await checkSent(ARBITRUM, TX, "cancel", "0xdeadbeef")).toBe("other");
      // Carried by another contract's log, it proves nothing.
      vi.mocked(getEvmReceipt).mockResolvedValue(withData(OTHER, MESSAGE_TOPIC, "0x00ffabcd123400"));
      expect(await checkSent(ARBITRUM, TX, "swap", PAYLOAD)).toBe("no_log");
    });

    it("tells this intent's swap or cancel from another's on the hub", async () => {
      const hash = `0x${"e".repeat(64)}`;
      vi.mocked(getEvmReceipt).mockResolvedValue(withData(SONIC.swapContract, INTENT_CANCELLED_TOPIC, hash));
      expect(await checkSent(SONIC, TX, "cancel", hash)).toBe("ok");
      expect(await checkSent(SONIC, TX, "cancel", `0x${"f".repeat(64)}`)).toBe("other");
    });
  });

  it("fails as CHAIN_UNAVAILABLE when the chain can't be read", async () => {
    vi.mocked(getEvmReceipt).mockRejectedValue(new Error("rpc https://secret"));
    await expect(checkSent(ARBITRUM, TX, "swap")).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE" });
  });
});
