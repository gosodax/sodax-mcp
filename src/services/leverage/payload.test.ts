/**
 * A withdraw's relay payload, as this server checks it, is the one the SDK's own vault withdraw sends: the SDK builds
 * the hub wallet's calls with `constructCreateIntentData`, and `findIntentMismatch` compares the built payload with
 * `createIntentPayload(intent, false)`. Equal with the installed SDK, with a partner fee and without.
 */

import { EvmSolverService, Sodax } from "@sodax/sdk";
import { HUB_CHAIN_KEY } from "@sodax/types";
import { describe, expect, it } from "vitest";
import { type IntentJson, createIntentPayload, initSodax } from "../sodax.js";
import { VAULTS } from "./vaults.js";

await initSodax();

const config = new Sodax().config;
const HUB_WALLET = `0x${"c".repeat(40)}` as const;
const USER = "0x1234567890123456789012345678901234567890";
const ARB_USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";

type Params = Parameters<typeof EvmSolverService.constructCreateIntentData>[0];

const WITHDRAW = {
  srcChainKey: HUB_CHAIN_KEY,
  srcAddress: HUB_WALLET,
  inputToken: VAULTS[0].address,
  inputAmount: 2n * 10n ** 18n,
  dstChainKey: "0xa4b1.arbitrum",
  dstAddress: USER,
  outputToken: ARB_USDC,
  minOutputAmount: 4_850_000n,
  deadline: 1_793_001_289n,
  allowPartialFill: false,
  solver: `0x${"0".repeat(40)}`,
  data: "0x",
} as unknown as Params;

const json = (intent: object) =>
  Object.fromEntries(
    Object.entries(intent).map(([key, value]) => [key, typeof value === "bigint" ? String(value) : value]),
  ) as unknown as IntentJson;

describe("a withdraw's relay payload", () => {
  it.each([
    ["without a partner fee", undefined],
    ["with a partner fee", { address: `0x${"f".repeat(40)}` as const, percentage: 10 }],
  ])("is the one the SDK's withdraw sends, %s", (_case, fee) => {
    const [payload, intent] = EvmSolverService.constructCreateIntentData(WITHDRAW, HUB_WALLET, config, fee);
    expect(createIntentPayload(json(intent), false)).toBe(payload);
  });
});
