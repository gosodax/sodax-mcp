/**
 * The hub receipt reads against Sonic: `pnpm test:contract`. Reads only. A hub transaction whose wallet calls failed is
 * a fixed one from the chain's history; a created intent is a recent one, found through the SDK's own ABI.
 */

import { IntentsAbi } from "@sodax/sdk";
import { solverConfig, spokeChainConfig } from "@sodax/types";
import { http, type Hex, createPublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { initSodax } from "../sodax.js";
import { createdIntentIn, hookFailedIn } from "./hubTx.js";

await initSodax();

// A relayed deposit the hub asset manager ran, whose hub wallet calls failed (block 81,697,283).
const HOOK_FAILED_TX = "0xa9a798cbf09ea3c0df2ee3017930ad2b18ea700f5477191b1cac483f5ab9e67f";
const SONIC_BLOCKS = 50_000n; // about a day

describe("hub transactions on Sonic", () => {
  it("finds the asset manager's HookFailed, under the deployed contract's topic", async () => {
    expect(await hookFailedIn(HOOK_FAILED_TX)).toBe(true);
    expect(await createdIntentIn(HOOK_FAILED_TX, `0x${"ab".repeat(32)}`)).toBe(false);
  });

  it("finds a recent intent created, and no other hash, with no HookFailed", async () => {
    const sonic = createPublicClient({ transport: http(spokeChainConfig.sonic.rpcUrl) });
    const toBlock = await sonic.getBlockNumber();
    const created = await sonic.getContractEvents({
      address: solverConfig.intentsContract as Hex,
      abi: IntentsAbi,
      eventName: "IntentCreated",
      fromBlock: toBlock - SONIC_BLOCKS,
      toBlock,
    });
    const log = created.at(-1);
    if (!log?.args.intentHash) throw new Error(`No intent created on the hub in ${SONIC_BLOCKS} blocks`);
    expect(await createdIntentIn(log.transactionHash, log.args.intentHash)).toBe(true);
    expect(await createdIntentIn(log.transactionHash, `0x${"ab".repeat(32)}`)).toBe(false);
    expect(await hookFailedIn(log.transactionHash)).toBe(false);
  });
});
