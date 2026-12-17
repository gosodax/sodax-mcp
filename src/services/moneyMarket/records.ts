/** What a prepared money market action keeps for its track calls: the relay data, and where a payout goes. */

import { Records, SEND_GRACE_MS, SIGN_WINDOW_MS, keepMs } from "../shared/recordStore.js";
import type { MmRecord } from "./types.js";

export const mmRecords = new Records<MmRecord>("moneyMarket");

/** The latest after its prepare a build is still sent and submitted: a figure offered now must still hold then. */
export const MM_LATEST_SEND_MS = SIGN_WINDOW_MS + SEND_GRACE_MS;
/** An action is followed this long from its first track call. */
export const MM_WAIT_MS = 45 * 60 * 1000;
export const MM_KEEP_MS = keepMs(MM_WAIT_MS);
