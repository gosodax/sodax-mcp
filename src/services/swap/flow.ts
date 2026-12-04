/**
 * A swap's intent flow: its records, the Swaps API its lifecycle routes sit under, and its cancel, which the Swaps API
 * builds and the source adapter checks before anyone signs it.
 */

import { SODAX_SWAPS_BASE_URL } from "../../constants.js";
import type { IntentFlow } from "../shared/intent/flow.js";
import type { IntentRecord } from "../shared/intent/records.js";
import { Records } from "../shared/recordStore.js";
import { buildCancel } from "./swapsApi.js";

export const swapRecords = new Records<IntentRecord>("swap");

export const SWAP: IntentFlow = {
  product: "swap",
  records: swapRecords,
  base: SODAX_SWAPS_BASE_URL,
  cancelStep: (source, record) => source.adapter.cancelStep(source, record.intent, buildCancel),
};
