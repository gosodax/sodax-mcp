/**
 * `checkSent` against a live chain: `pnpm test:contract`. Reads only. A recent swap from Sonic is found through the
 * SDK's own ABI, not this server's log reading, then checked the way track checks one: its intent's hash in its own
 * IntentCreated log, and no other hash.
 */

import { IntentsAbi } from "@sodax/sdk";
import { solverConfig, spokeChainConfig } from "@sodax/types";
import { http, type Hex, createPublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { initSodax } from "../sodax.js";
import SOLANA_SENT from "./__fixtures__/solana-sent.json" with { type: "json" };
import { toChain } from "./resolver.js";
import { INTENT_CREATED_TOPIC, checkSent } from "./sentTx.js";
import { pinnedSourceOf } from "./sources/index.js";

await initSodax();

const SONIC_BLOCKS = 50_000n; // about a day

describe("checkSent on Sonic", () => {
  it("finds a recent swap's intent hash in its own IntentCreated log, and no other hash", async () => {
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
    expect(log.topics[0]).toBe(INTENT_CREATED_TOPIC);
    const hub = pinnedSourceOf("sonic");
    if (!hub) throw new Error("Sonic is no source");
    const source = { ...hub, chain: toChain("sonic") };
    expect(await checkSent(source, log.transactionHash, "swap", log.args.intentHash)).toBe("ok");
    expect(await checkSent(source, log.transactionHash, "swap", `0x${"ab".repeat(32)}`)).toBe("other");
  });
});

describe("checkSent on Solana", () => {
  it("finds the payload's keccak in recorded messages and deposits read live, and no other payload's", async () => {
    const solana = pinnedSourceOf("solana");
    if (!solana) throw new Error("Solana is no source");
    const source = { ...solana, chain: toChain("solana") };
    for (const { signature, payload } of [SOLANA_SENT.message, SOLANA_SENT.deposit, SOLANA_SENT.swap]) {
      expect(await checkSent(source, signature, "moneyMarket", payload)).toBe("ok");
      expect(await checkSent(source, signature, "moneyMarket", `0x${"ab".repeat(64)}`)).toBe("other");
    }
  });
});
