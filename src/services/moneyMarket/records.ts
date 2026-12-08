/** What a prepared money market action keeps for its track calls: the relay data, and where a payout goes. */

import { LAST_ANSWER_MS, Records } from "../shared/recordStore.js";
import type { MmRecord } from "./types.js";

export const mmRecords = new Records<MmRecord>("moneyMarket");

/** How long a build is offered for signing: the prepare result's `expiresAt`. */
export const SIGN_WINDOW_MS = 5 * 60 * 1000;
export const SIGN_WINDOW_TEXT = `${SIGN_WINDOW_MS / 60_000} minutes`;
/** A build is still submitted this long past it: a money market action has no on-chain deadline. */
const MM_GRACE_MS = 30 * 60 * 1000;
/** The latest after its prepare a build is still sent and submitted: a figure offered now must still hold then. */
export const MM_LATEST_SEND_MS = SIGN_WINDOW_MS + MM_GRACE_MS;
/** An action is followed this long from its first track call. */
export const MM_WAIT_MS = 45 * 60 * 1000;
/** How long a build is kept: one sent at the very end of its grace is still followed for the whole wait. */
export const MM_KEEP_MS = SIGN_WINDOW_MS + MM_GRACE_MS + MM_WAIT_MS + LAST_ANSWER_MS;
