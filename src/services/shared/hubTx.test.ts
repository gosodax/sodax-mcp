import { assetManagerAbi } from "@sodax/sdk";
import { HUB_CHAIN_KEY, hubConfig } from "@sodax/types";
import { getAbiItem, toEventSelector } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type EvmReceipt, getEvmReceipt, initSodax, swapContractFor } from "../sodax.js";
import { clearHubReceipts, createdIntentIn, hookFailedIn } from "./hubTx.js";
import { HOOK_FAILED_TOPIC, INTENT_CREATED_TOPIC } from "./sentTx.js";

vi.mock("../sodax.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../sodax.js")>()),
  getEvmReceipt: vi.fn(),
}));

await initSodax();

const HUB_TX = `0x${"1".repeat(64)}`;
const INTENT_HASH = `0x${"ab".repeat(32)}`;
const OTHER = `0x${"9".repeat(40)}`;
const ASSET_MANAGER = hubConfig.addresses.assetManager;
const INTENTS = swapContractFor(HUB_CHAIN_KEY) ?? "";
const log = (address: string, topic: string, data = "0x") => ({ address, topics: [topic], data });
const mined = (logs: EvmReceipt["logs"], reverted = false) =>
  vi.mocked(getEvmReceipt).mockResolvedValue({ reverted, logs });

beforeEach(() => {
  clearHubReceipts();
  vi.mocked(getEvmReceipt).mockReset();
});

describe("hookFailedIn", () => {
  it("goes by the deployed asset manager's event, which the SDK's ABI doesn't match", () => {
    expect(HOOK_FAILED_TOPIC).toBe(toEventSelector("HookFailed(address,string)"));
    // If the SDK's ABI is fixed, this fails: then take the topic from it.
    expect(HOOK_FAILED_TOPIC).not.toBe(toEventSelector(getAbiItem({ abi: assetManagerAbi, name: "HookFailed" })));
  });

  it("finds the hub asset manager's HookFailed, whichever wallet ran the calls", async () => {
    mined([log(ASSET_MANAGER, HOOK_FAILED_TOPIC, `0x${"0".repeat(24)}${"4".repeat(40)}`)]);
    expect(await hookFailedIn(HUB_TX)).toBe(true);
    expect(getEvmReceipt).toHaveBeenCalledWith(HUB_CHAIN_KEY, HUB_TX);
  });

  it("takes no HookFailed another contract logged, nor a hub transaction without one", async () => {
    mined([log(OTHER, HOOK_FAILED_TOPIC)]);
    expect(await hookFailedIn(HUB_TX)).toBe(false);
    clearHubReceipts();
    mined([log(INTENTS, INTENT_CREATED_TOPIC)]);
    expect(await hookFailedIn(HUB_TX)).toBe(false);
  });

  it("retries a hub transaction its node doesn't show yet, and reads a mined one once", async () => {
    vi.mocked(getEvmReceipt).mockResolvedValue(null);
    await expect(hookFailedIn(HUB_TX)).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE", retryable: true });
    vi.mocked(getEvmReceipt).mockRejectedValue(new Error("rpc down"));
    await expect(hookFailedIn(HUB_TX)).rejects.toMatchObject({ code: "CHAIN_UNAVAILABLE", retryable: true });
    mined([]);
    expect(await hookFailedIn(HUB_TX)).toBe(false);
    expect(await createdIntentIn(HUB_TX.toUpperCase().replace("0X", "0x"), INTENT_HASH)).toBe(false);
    expect(getEvmReceipt).toHaveBeenCalledTimes(3);
  });
});

describe("createdIntentIn", () => {
  const created = (address = INTENTS, hash = INTENT_HASH) =>
    log(address, INTENT_CREATED_TOPIC, `0x${"0".repeat(64)}${hash.slice(2)}`);

  it("finds this intent created by the hub's intents contract", async () => {
    mined([created()]);
    expect(await createdIntentIn(HUB_TX, INTENT_HASH)).toBe(true);
  });

  it.each([
    ["another intent", [created(INTENTS, `0x${"cd".repeat(32)}`)], false],
    ["an intent another contract logged", [created(OTHER)], false],
    ["the hub wallet's calls failed", [log(ASSET_MANAGER, HOOK_FAILED_TOPIC)], false],
    ["a reverted transaction", [created()], true],
  ] as const)("finds none for %s", async (_, logs, reverted) => {
    mined([...logs], reverted);
    expect(await createdIntentIn(HUB_TX, INTENT_HASH)).toBe(false);
  });
});
