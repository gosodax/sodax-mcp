/**
 * The hub receipt reads for tests that `vi.mock` `../hubTx.js`: every hub tx ran its calls and created the intent.
 * Not built.
 */

import { vi } from "vitest";
import type * as HubTx from "../hubTx.js";

export const hookFailedIn = vi.fn<typeof HubTx.hookFailedIn>(async () => false);
export const createdIntentIn = vi.fn<typeof HubTx.createdIntentIn>(async () => true);
export const clearHubReceipts = vi.fn<typeof HubTx.clearHubReceipts>();
