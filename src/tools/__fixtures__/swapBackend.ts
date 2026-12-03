/**
 * Shared setup for the swap tool tests: a kept quote for the recorded Arbitrum deposit, and a stubbed Swaps API that
 * records its calls. Not built.
 */

import { vi } from "vitest";
import { SODAX_SWAPS_BASE_URL } from "../../constants.js";
import { catalogFetch } from "../../services/shared/__fixtures__/catalog.js";
import { CREATOR, DEPOSIT_TX, USER } from "../../services/shared/__fixtures__/deposit.js";
import type { IntentRecord } from "../../services/shared/intent/records.js";
import { INTENT_KEEP_MS, deadlineMs } from "../../services/shared/intent/state.js";
import type { StoredRecord } from "../../services/shared/recordStore.js";
import { swapRecords } from "../../services/swap/flow.js";

export const NOW = Date.parse("2026-10-26T12:00:00Z");
export const DEADLINE = String(NOW / 1000 + 15 * 60);
export { CREATOR, USER } from "../../services/shared/__fixtures__/deposit.js";
export const ARBITRUM = "0xa4b1.arbitrum";
export const TX = DEPOSIT_TX;

export const INTENT = {
  intentId: "7",
  creator: CREATOR,
  inputToken: "0xdB7BdA65c3a1C51D64dC4444e418684677334109",
  outputToken: "0x29219dd400f2Bf60E5a23d13Be72B486D4038894",
  inputAmount: "5000000",
  minOutputAmount: "4941968",
  deadline: DEADLINE,
  allowPartialFill: false,
  srcChain: "23",
  dstChain: "146",
  srcAddress: USER,
  dstAddress: USER,
  solver: `0x${"0".repeat(40)}`,
  data: "0x",
};

/** A quote kept for the current caller, for as long as prepare keeps one. */
export function cacheQuote(overrides: Partial<Omit<IntentRecord, keyof StoredRecord>> = {}): Promise<IntentRecord> {
  const entry = {
    srcChainKey: ARBITRUM,
    dstChainKey: "sonic",
    srcAddress: USER,
    intent: INTENT,
    relayData: { address: CREATOR, payload: "0x" },
    minimumReceived: { amount: "4.941968", symbol: "USDC", chainName: "Sonic" },
    ...overrides,
  };
  return swapRecords.put(entry, deadlineMs(entry) + INTENT_KEEP_MS);
}

/** The current caller's quote, as track and cancel read it. */
export async function cachedQuote(quoteId: string): Promise<IntentRecord> {
  const quote = await swapRecords.get(quoteId);
  if (!quote || quote === "key_mismatch") throw new Error(`no quote ${quoteId} for this caller`);
  return quote;
}

export interface Backend {
  /** Replaces the recorded chain config. */
  configs?: string;
  /** The submit-tx row, or `null` for a 404; after a submit the stub reports `pending` unless set. */
  row?: Record<string, unknown> | null;
  status?: () => Response;
  submit?: () => Response;
  relay?: () => Response | Promise<Response>;
  cancelTx?: Record<string, unknown>;
  /** Answers any other Swaps API route: without it, one is an error. */
  other?: (path: string, body?: Record<string, unknown>) => Response | Promise<Response>;
}

/** Serves the catalog and the Swaps API routes track and cancel use; records each Swaps API call. */
export function stubBackend(backend: Backend = {}) {
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  let submitted = false;
  const serveCatalog = catalogFetch(undefined, backend.configs);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.startsWith(`${SODAX_SWAPS_BASE_URL}/`) || url.endsWith("/tokens")) return serveCatalog(input, init);
    const path = url.slice(SODAX_SWAPS_BASE_URL.length);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, body });
    if (path.startsWith("/submit-tx/status?")) {
      if (backend.status) return backend.status();
      const row = backend.row !== undefined ? backend.row : submitted ? { status: "pending" } : null;
      return row
        ? Response.json({ success: true, data: { txHash: TX, srcChainKey: ARBITRUM, processingAttempts: 0, ...row } })
        : Response.json({ message: "Swap transaction not found" }, { status: 404 });
    }
    if (path === "/submit-tx") {
      submitted = true;
      return backend.submit?.() ?? Response.json({ success: true, data: { status: "inserted", message: "ok" } });
    }
    if (path === "/intents/submit")
      return backend.relay?.() ?? Response.json({ result: { success: true, message: "" } });
    if (path === "/intents/cancel") return Response.json({ tx: backend.cancelTx });
    if (backend.other) return backend.other(path, body);
    throw new Error(`unexpected Swaps API call ${path}`);
  });
  return calls;
}

export { type ToolOut, callTool } from "./swapClient.js";
