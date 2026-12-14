/**
 * Swaps from non-EVM chains against live chains: `pnpm test:contract`. Unsigned builds only, where they need no
 * funded sender (NEAR, Solana, native Sui).
 */

import { reverseEncodeAddress } from "@sodax/sdk";
import { spokeChainConfig } from "@sodax/types";
import { beforeAll, describe, expect, it } from "vitest";
import fixtures from "../services/shared/__fixtures__/non-evm-txs.json" with { type: "json" };
import { toChain } from "../services/shared/resolver.js";
import { pinnedSourceOf } from "../services/shared/sources/index.js";
import type { NonEvmStep, Source, SwapToBuild } from "../services/shared/sources/types.js";
import { buildNonEvmDeposit, createIntentPayload, initSodax } from "../services/sodax.js";

beforeAll(async () => {
  await initSodax();
});

const sourceOf = (chainKey: string): Source => {
  const source = pinnedSourceOf(chainKey);
  if (source?.kind !== "spoke") throw new Error(`no spoke source for ${chainKey}`);
  return { ...source, chain: toChain(chainKey) };
};
/** The fixture's swap, rebuilt live for 1000 base units of `token`; `to` is what the Swaps API's build calls. */
function swapOf(chainKey: keyof typeof fixtures, token: string, to?: string): SwapToBuild {
  const { intent } = fixtures[chainKey];
  const srcAddress = reverseEncodeAddress(chainKey as never, intent.srcAddress as `0x${string}`);
  return {
    kind: "swap",
    request: { srcChainKey: chainKey, srcAddress, inputToken: token, inputAmount: 1000n },
    built: { intent, relayData: { address: intent.creator, payload: createIntentPayload(intent) }, tx: { to } },
    approved: true,
    symbol: "TKN",
  } as unknown as SwapToBuild;
}

describe("swaps from non-EVM chains, live", () => {
  // Through the adapter: Solana's build must call the packaged programs it read from the chain.
  it.each([
    ["near", "NEAR"],
    ["solana", "11111111111111111111111111111111"],
  ] as const)("builds a %s swap tx with the SDK, as its wallet signs it", async (chainKey, token) => {
    const source = sourceOf(chainKey);
    const swap = swapOf(chainKey, token);
    const { steps } = await source.adapter.prepareSwap(source, swap);
    const { tx } = steps[0] as NonEvmStep & { tx: Record<string, unknown> };
    // The fields the signing hint names.
    if (chainKey === "near") {
      expect(Object.keys(tx.params as object)).toEqual(
        expect.arrayContaining(["contractId", "method", "args", "deposit", "gas"]),
      );
      expect(tx.signerId).toBe(swap.request.srcAddress);
    } else {
      expect(Object.keys(tx)).toEqual(expect.arrayContaining(["from", "to", "data"]));
    }
  });

  it("builds a Sui swap tx with its sender set, so no other account's wallet signs it", async () => {
    const source = sourceOf("sui");
    const token = spokeChainConfig.sui.nativeToken;
    const swap = swapOf("sui", token);
    // The package the SDK reads from the chain, as the Swaps API's own build would name it.
    const { to } = (await buildNonEvmDeposit({
      srcChainKey: "sui",
      srcAddress: swap.request.srcAddress,
      token,
      amount: 1000n,
      to: swap.built.intent.creator,
      payload: swap.built.relayData.payload,
    })) as { to: string };
    const { steps } = await source.adapter.prepareSwap(source, swapOf("sui", token, to));
    const { tx } = steps[0] as NonEvmStep & { tx: { from: string; data: string } };
    expect(tx.from).toBe(swap.request.srcAddress);
    expect(JSON.parse(tx.data).sender).toBe(swap.request.srcAddress);
  });
});
