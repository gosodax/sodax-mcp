/**
 * The Swaps API's swap build, answered as the live API answers it: the SDK's own builders make the intent for a body
 * and the tx for the intent (the live builds match them byte for byte, see sodax.test.ts). A test that plays an
 * upstream building the wrong thing replaces parts of it.
 */

import { EvmSolverService, Sodax } from "@sodax/sdk";
import { vi } from "vitest";
import { CREATOR } from "../../services/shared/__fixtures__/deposit.js";
import type { IntentJson } from "../../services/sodax.js";

// The real builders, whatever a test mocks of that module.
const sdk = await vi.importActual<typeof import("../../services/sodax.js")>("../../services/sodax.js");
// The SDK's own intent builders, which the live API runs; they read no chain.
const builder = new Sodax();

/** The user's hub wallet (the intent's creator), as the tests' mocked lookup returns it. */
export const HUB_WALLET = CREATOR as `0x${string}`;

export type IntentsBody = Record<string, string> & { partnerFee?: { address: `0x${string}`; percentage: number } };

/** The intent the SDK builds for an `/intents` body, with its numbers as the API's strings. */
export async function sdkIntent(body: IntentsBody) {
  const params = {
    ...body,
    inputAmount: BigInt(body.inputAmount),
    minOutputAmount: BigInt(body.minOutputAmount),
    deadline: BigInt(body.deadline),
    allowPartialFill: false,
  } as unknown as Parameters<typeof EvmSolverService.constructCreateIntentData>[0];
  const [, intent] = EvmSolverService.constructCreateIntentData(params, HUB_WALLET, builder.config, body.partnerFee);
  const json = Object.entries(intent).map(([key, value]) => [key, typeof value === "bigint" ? String(value) : value]);
  return Object.fromEntries(json) as IntentJson;
}

/** What to replace in a build: */
export interface BuildChanges {
  /** the intent JSON (also signed), */
  intent?: Partial<IntentJson>;
  /** only the intent inside the signed bytes, */
  signedIntent?: Partial<IntentJson>;
  /** the relay data, */
  relayAddress?: string;
  relayPayload?: string;
  /** only the intent inside the relay payload, */
  payloadIntent?: Partial<IntentJson>;
  /** and the tx itself. */
  swapTo?: string;
  swapValue?: string;
  swapData?: string;
}

/** `/intents`' answer for a swap from an EVM chain: its intent, the tx `from` sends, and the relay data. */
export async function builtSwap(body: IntentsBody, from: string, change: BuildChanges = {}) {
  const intent: IntentJson = { ...(await sdkIntent(body)), ...change.intent };
  const signed = await sdk.rebuildSwapTx({
    srcChainKey: body.srcChainKey,
    srcAddress: body.srcAddress,
    token: body.inputToken,
    amount: BigInt(body.inputAmount),
    intent: { ...intent, ...change.signedIntent },
  });
  if (!signed) throw new Error("the stub's intent didn't encode");
  const tx = {
    from,
    to: change.swapTo ?? signed.to,
    value: change.swapValue ?? String(signed.value),
    data: change.swapData ?? signed.data,
  };
  // The relay payload the SDK builds for the intent JSON, so a signed intent that differs fails at tx.data.
  const payloadIntent = { ...intent, ...change.payloadIntent };
  const payload = change.relayPayload ?? sdk.createIntentPayload(payloadIntent, body.srcChainKey === "sonic");
  return { tx, intent, relayData: { address: change.relayAddress ?? HUB_WALLET, payload } };
}
