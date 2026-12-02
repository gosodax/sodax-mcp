/**
 * A vault deposit's or withdraw's track: the intent's, and once a deposit is delivered, the shares the user now holds,
 * read once, which their wallet won't show.
 */

import { sameHex } from "../../constants.js";
import { intentRecord } from "../shared/intent/records.js";
import { type TrackInput, type TrackResult, trackIntentWaiting } from "../shared/intent/track.js";
import { LEVERAGE } from "./flow.js";
import { type PositionRow, positions } from "./position.js";
import { VAULTS } from "./vaults.js";

export type LeverageTrackResult = TrackResult & { held?: PositionRow };

export async function trackLeverage(input: TrackInput): Promise<LeverageTrackResult> {
  const result = await trackIntentWaiting(LEVERAGE, input);
  if (result.status !== "delivered" || result.operation !== "deposit") return result;
  // The record again, for the address the shares are held for: the result carries no address.
  const record = await intentRecord(LEVERAGE.records, result.quoteId).catch(() => undefined);
  const vault =
    record?.vault === undefined ? undefined : VAULTS.find(({ address }) => sameHex(address, record.vault ?? ""));
  if (!record || !vault) return result;
  const [held] = await positions(record.srcAddress, record.srcChainKey, vault)
    .then(({ rows }) => rows)
    .catch(() => []);
  return held ? { ...result, held } : result;
}
