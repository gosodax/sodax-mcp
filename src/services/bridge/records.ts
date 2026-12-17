/** What a prepared bridge keeps for its track calls: the relay data submit-tx takes back, and where it goes. */

import { Records, type StoredRecord, keepMs } from "../shared/recordStore.js";
import type { BuiltBridge } from "./bridgeApi.js";

export interface BridgeRecord extends StoredRecord {
  srcChainKey: string;
  dstChainKey: string;
  srcAddress: string;
  relayData: BuiltBridge["relayData"];
  /** From Sonic, the deposit's calldata: its logs carry nothing of the build, so the transaction itself must. */
  depositCalldata?: string;
}

export const bridgeRecords = new Records<BridgeRecord>("bridge");

/** A bridge is followed this long from its first track call: the bridge service gives up on a relay at 30 minutes. */
export const BRIDGE_WAIT_MS = 45 * 60 * 1000;
export const BRIDGE_KEEP_MS = keepMs(BRIDGE_WAIT_MS);
