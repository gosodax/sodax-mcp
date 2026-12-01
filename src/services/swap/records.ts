/** What a prepared swap keeps for its track and cancel calls: the intent and relay data submit-tx takes back. */

import { Records, type StoredRecord } from "../shared/recordStore.js";
import type { BuiltIntent } from "./swapsApi.js";

export interface SwapRecord extends StoredRecord {
  srcChainKey: string;
  dstChainKey: string;
  srcAddress: string;
  intent: BuiltIntent["intent"];
  relayData: BuiltIntent["relayData"];
  /** The least the recipient gets, as track reports it once the swap is filled. */
  minimumReceived: { amount: string; symbol: string; chainName: string };
}

export const swapRecords = new Records<SwapRecord>("swap");
