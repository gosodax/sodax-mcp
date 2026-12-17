import { IntentCreatedEventAbi, IntentsAbi } from "@sodax/sdk";
import { moneyMarketConfig } from "@sodax/types";
import { decodeAbiParameters, getAbiItem, parseAbiParameters, toEventSelector } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import HUB_RECEIPTS from "../moneyMarket/__fixtures__/track/hub-receipts.json" with { type: "json" };
import { type EvmReceipt, getEvmReceipt, getEvmTxInput, getSolanaTx, initSodax } from "../sodax.js";
import { DEPOSIT_RECEIPT, DEPOSIT_TX } from "./__fixtures__/deposit.js";
import SOLANA_SENT from "./__fixtures__/solana-sent.json" with { type: "json" };
import { toChain } from "./resolver.js";
import { INTENT_CANCELLED_TOPIC, INTENT_CREATED_TOPIC, MESSAGE_TOPIC, checkSent } from "./sentTx.js";
import { pinnedSourceOf } from "./sources/index.js";
import type { Source } from "./sources/types.js";

vi.mock("../sodax.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../sodax.js")>()),
  getEvmReceipt: vi.fn(),
  getEvmTxInput: vi.fn(),
  getSolanaTx: vi.fn(),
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

// What the record's own transaction carries: every log here does, so only its kind and emitter tell.
const MARK = "0xfeed";
const receipt = (logs: [address: string, topic: string][], reverted = false): EvmReceipt => ({
  reverted,
  logs: logs.map(([address, topic]) => ({ address, topics: [topic], data: `0x00${MARK.slice(2)}00` })),
});
const mined = (logs: [string, string][], reverted = false) =>
  vi.mocked(getEvmReceipt).mockResolvedValue(receipt(logs, reverted));

beforeEach(() => {
  vi.mocked(getEvmReceipt).mockResolvedValue(null);
  vi.mocked(getEvmTxInput).mockResolvedValue(null);
  vi.mocked(getSolanaTx).mockReset().mockResolvedValue(null);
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
  it("finds the mark only on a byte's boundary", async () => {
    vi.mocked(getEvmReceipt).mockResolvedValue({
      reverted: false,
      logs: [{ address: connection, topics: [MESSAGE_TOPIC], data: "0x0feed0" }],
    });
    expect(await checkSent(ARBITRUM, TX, "swap", MARK)).toBe("other");
  });

  it("reads nothing for a chain that isn't EVM and has no read of a sent transaction", async () => {
    for (const chainKey of ["stellar", "sui", "injective-1", "near"]) {
      expect(await checkSent(sourceOn(chainKey), "sig", "swap", MARK)).toBe("ok");
    }
    expect(getEvmReceipt).not.toHaveBeenCalled();
    expect(getSolanaTx).not.toHaveBeenCalled();
  });

  it("tells a transaction its node has from one it doesn't know", async () => {
    expect(await checkSent(ARBITRUM, TX, "swap", MARK)).toBe("unseen");
    vi.mocked(getEvmTxInput).mockResolvedValue("0x");
    expect(await checkSent(ARBITRUM, TX, "swap", MARK)).toBe("not_mined");
  });

  it("refuses a reverted transaction whatever it logged", async () => {
    mined([[connection, MESSAGE_TOPIC]], true);
    expect(await checkSent(ARBITRUM, TX, "swap", MARK)).toBe("reverted");
  });

  it.each(["swap", "bridge", "cancel"] as const)("takes a spoke's %s by its connection's Message", async kind => {
    mined([[connection, MESSAGE_TOPIC]]);
    expect(await checkSent(ARBITRUM, TX, kind, MARK)).toBe("ok");
    expect(await checkSent(ARBITRUM, TX.toUpperCase().replace("0X", "0x"), kind, MARK)).toBe("ok");
  });

  it("refuses an approve, and a Message another contract logged", async () => {
    mined([[OTHER, APPROVAL_TOPIC]]);
    expect(await checkSent(ARBITRUM, TX, "swap", MARK)).toBe("no_log");
    mined([[OTHER, MESSAGE_TOPIC]]);
    expect(await checkSent(ARBITRUM, TX, "bridge", MARK)).toBe("no_log");
  });

  it("tells a deposit in a transaction that sends more than one, of any kind but a cancel", async () => {
    mined([
      [connection, MESSAGE_TOPIC],
      [connection, MESSAGE_TOPIC],
    ]);
    expect(await checkSent(ARBITRUM, TX, "swap", MARK)).toBe("multiple");
    expect(await checkSent(ARBITRUM, TX, "bridge", MARK)).toBe("multiple");
    expect(await checkSent(ARBITRUM, TX, "moneyMarket", MARK)).toBe("multiple");
    // A cancel is relayed as its transaction, every message in it.
    expect(await checkSent(ARBITRUM, TX, "cancel", MARK)).toBe("ok");
    mined([
      [SONIC.swapContract, INTENT_CREATED_TOPIC],
      [SONIC.swapContract, INTENT_CREATED_TOPIC],
    ]);
    expect(await checkSent(SONIC, TX, "swap", MARK)).toBe("multiple");
  });

  it("tells a hub bridge sending several transfers by its calldata first: another build's is another's", async () => {
    vi.mocked(getEvmTxInput).mockResolvedValue(MARK);
    mined([
      [OTHER, MESSAGE_TOPIC],
      [OTHER, MESSAGE_TOPIC],
    ]);
    expect(await checkSent(SONIC, TX, "bridge", { calldata: MARK })).toBe("multiple");
    expect(await checkSent(SONIC, TX, "bridge", { calldata: "0xdeadbeef" })).toBe("other");
  });

  it("calls none of several deposits multiple when none is this record's", async () => {
    vi.mocked(getEvmReceipt).mockResolvedValue({
      reverted: false,
      logs: [connection, connection].map(address => ({ address, topics: [MESSAGE_TOPIC], data: "0x00" })),
    });
    expect(await checkSent(ARBITRUM, TX, "swap", MARK)).toBe("other");
  });

  it("takes a hub swap by the intents contract's IntentCreated, a hub cancel by its IntentCancelled", async () => {
    mined([[SONIC.swapContract, INTENT_CREATED_TOPIC]]);
    expect(await checkSent(SONIC, TX, "swap", MARK)).toBe("ok");
    expect(await checkSent(SONIC, TX, "cancel", MARK)).toBe("no_log");
    mined([[SONIC.swapContract, INTENT_CANCELLED_TOPIC]]);
    expect(await checkSent(SONIC, TX, "cancel", MARK)).toBe("ok");
    expect(await checkSent(SONIC, TX, "swap", MARK)).toBe("no_log");
    mined([[OTHER, INTENT_CREATED_TOPIC]]);
    expect(await checkSent(SONIC, TX, "swap", MARK)).toBe("no_log");
  });

  it("takes a hub bridge by any Message, since the SDK's config names no hub connection", async () => {
    vi.mocked(getEvmTxInput).mockResolvedValue(MARK);
    mined([[OTHER, MESSAGE_TOPIC]]);
    expect(await checkSent(SONIC, TX, "bridge", { calldata: MARK })).toBe("ok");
    mined([[SONIC.swapContract, APPROVAL_TOPIC]]);
    expect(await checkSent(SONIC, TX, "bridge", { calldata: MARK })).toBe("no_log");
  });

  it("takes a hub money market action by the lending pool's own log, on a real hub receipt", async () => {
    const calldata = "0xAbCdEf12";
    vi.mocked(getEvmTxInput).mockResolvedValue(`0x65a3b0a5${"0".repeat(56)}abcdef12`);
    for (const action of ["supply", "borrow", "withdraw", "repay"] as const) {
      vi.mocked(getEvmReceipt).mockResolvedValue(HUB_RECEIPTS[action].receipt);
      expect(await checkSent(SONIC, TX, "moneyMarket", { calldata })).toBe("ok");
    }
    // Another action's build, or no pool log at all (an approve's transaction), is not this one.
    vi.mocked(getEvmTxInput).mockResolvedValue("0xabcdef13");
    expect(await checkSent(SONIC, TX, "moneyMarket", { calldata })).toBe("other");
    mined([
      [SONIC.swapContract, APPROVAL_TOPIC],
      [OTHER, MESSAGE_TOPIC],
    ]);
    expect(await checkSent(SONIC, TX, "moneyMarket", { calldata })).toBe("no_log");
    mined([[moneyMarketConfig.lendingPool, APPROVAL_TOPIC]], true);
    expect(await checkSent(SONIC, TX, "moneyMarket", { calldata })).toBe("reverted");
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

    it("tells a hub bridge's build by its calldata, as sent or wrapped by a smart wallet", async () => {
      const calldata = "0xAbCdEf12";
      mined([[OTHER, MESSAGE_TOPIC]]);
      vi.mocked(getEvmTxInput).mockResolvedValue("0xabcdef12");
      expect(await checkSent(SONIC, TX, "bridge", { calldata })).toBe("ok");
      vi.mocked(getEvmTxInput).mockResolvedValue(`0x1fad0000${"0".repeat(56)}abcdef1200000000`);
      expect(await checkSent(SONIC, TX, "bridge", { calldata })).toBe("ok");
      vi.mocked(getEvmTxInput).mockResolvedValue("0xabcdef13");
      expect(await checkSent(SONIC, TX, "bridge", { calldata })).toBe("other");
      // What its kind logs comes first: an approve's transaction is no bridge, whatever its calldata.
      mined([[SONIC.swapContract, APPROVAL_TOPIC]]);
      expect(await checkSent(SONIC, TX, "bridge", { calldata })).toBe("no_log");
      // Its calldata read also says whether its node knows it at all.
      vi.mocked(getEvmReceipt).mockReset().mockResolvedValue(null);
      expect(await checkSent(SONIC, TX, "bridge", { calldata })).toBe("not_mined");
      vi.mocked(getEvmTxInput).mockResolvedValue(null);
      expect(await checkSent(SONIC, TX, "bridge", { calldata })).toBe("unseen");
      expect(getEvmReceipt).toHaveBeenCalledTimes(1);
    });

    it("refuses to tell anything by an empty mark, which every transaction would carry", async () => {
      await expect(checkSent(SONIC, TX, "bridge", { calldata: "0x" })).rejects.toMatchObject({ code: "INTERNAL" });
      await expect(checkSent(ARBITRUM, TX, "swap", "")).rejects.toMatchObject({ code: "INTERNAL" });
      expect(getEvmReceipt).not.toHaveBeenCalled();
    });

    it("tells this intent's swap or cancel from another's on the hub", async () => {
      const hash = `0x${"e".repeat(64)}`;
      vi.mocked(getEvmReceipt).mockResolvedValue(withData(SONIC.swapContract, INTENT_CANCELLED_TOPIC, hash));
      expect(await checkSent(SONIC, TX, "cancel", hash)).toBe("ok");
      expect(await checkSent(SONIC, TX, "cancel", `0x${"f".repeat(64)}`)).toBe("other");
    });
  });

  describe("from Solana, whose relay submit carries the payload the transaction commits only the keccak of", () => {
    const SOLANA = sourceOn("solana");
    const { message, deposit, swap } = SOLANA_SENT;
    const OTHER_PAYLOAD = `0x${"ab".repeat(64)}`;

    it("finds a real message's and real deposits' payload in the connection's own instruction, and no other", async () => {
      for (const [{ signature, payload, tx }, kind] of [
        [message, "moneyMarket"],
        [deposit, "moneyMarket"],
        [swap, "swap"],
      ] as const) {
        vi.mocked(getSolanaTx).mockResolvedValue(tx);
        expect(await checkSent(SOLANA, signature, kind, payload)).toBe("ok");
        expect(getSolanaTx).toHaveBeenLastCalledWith(signature);
        expect(await checkSent(SOLANA, signature, kind, OTHER_PAYLOAD)).toBe("other");
      }
    });

    it("refuses a signature its node doesn't have, a failed transaction, and one that sent nothing to SODAX", async () => {
      expect(await checkSent(SOLANA, message.signature, "moneyMarket", message.payload)).toBe("unseen");
      vi.mocked(getSolanaTx).mockResolvedValue({ ...message.tx, failed: true });
      expect(await checkSent(SOLANA, message.signature, "moneyMarket", message.payload)).toBe("reverted");
      // The payload's keccak in another program's instruction proves nothing.
      const elsewhere = message.tx.calls.map(call => ({ ...call, program: "11111111111111111111111111111111" }));
      vi.mocked(getSolanaTx).mockResolvedValue({ failed: false, calls: elsewhere });
      expect(await checkSent(SOLANA, message.signature, "moneyMarket", message.payload)).toBe("no_log");
      // A version the SDK doesn't build and the relay doesn't read sent nothing to SODAX.
      vi.mocked(getSolanaTx).mockResolvedValue("newer");
      expect(await checkSent(SOLANA, message.signature, "moneyMarket", message.payload)).toBe("no_log");
    });

    it("fails as CHAIN_UNAVAILABLE when Solana can't be read, and tells nothing by an empty payload", async () => {
      vi.mocked(getSolanaTx).mockRejectedValue(new Error("SDK call failed"));
      await expect(checkSent(SOLANA, message.signature, "swap", message.payload)).rejects.toMatchObject({
        code: "CHAIN_UNAVAILABLE",
        details: { chainKey: "solana" },
      });
      await expect(checkSent(SOLANA, message.signature, "swap", "0x")).rejects.toMatchObject({ code: "INTERNAL" });
    });
  });

  it("fails as CHAIN_UNAVAILABLE when the chain can't be read", async () => {
    vi.mocked(getEvmReceipt).mockRejectedValue(new Error("rpc https://secret"));
    await expect(checkSent(ARBITRUM, TX, "swap", MARK)).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE" });
  });
});
