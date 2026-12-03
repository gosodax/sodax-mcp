/** What a prepared bridge keeps for its track calls: the relay data submit-tx takes back, and where it goes. */

import { LAST_ANSWER_MS, Records, type StoredRecord } from "../shared/recordStore.js";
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

/** How long a build is offered for signing: the prepare result's `expiresAt`. */
export const SIGN_WINDOW_MS = 5 * 60 * 1000;
export const SIGN_WINDOW_TEXT = `${SIGN_WINDOW_MS / 60_000} minutes`;
/** A build is still submitted this long past it: a bridge has no on-chain deadline. */
const BRIDGE_GRACE_MS = 30 * 60 * 1000;
/** A bridge is followed this long from its first track call: the bridge service gives up on a relay at 30 minutes. */
export const BRIDGE_WAIT_MS = 45 * 60 * 1000;
/** How long a build is kept: one sent at the very end of its grace is still followed for the whole wait. */
export const BRIDGE_KEEP_MS = SIGN_WINDOW_MS + BRIDGE_GRACE_MS + BRIDGE_WAIT_MS + LAST_ANSWER_MS;
