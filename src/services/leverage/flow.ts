/**
 * A vault deposit's or withdraw's intent flow: its own records, the leverage-yield API its lifecycle routes sit under,
 * and its cancel, built here. The API can't build a withdraw's (its intent starts on the hub, not where the wallet
 * signs), so both are the signer's message to their hub wallet carrying the SDK's `cancelIntent(intent)` call.
 */

import { SODAX_LEVERAGE_BASE_URL } from "../../constants.js";
import { ActionError } from "../shared/errors.js";
import type { IntentFlow } from "../shared/intent/flow.js";
import type { IntentRecord } from "../shared/intent/records.js";
import { Records } from "../shared/recordStore.js";
import { cancelPayload } from "../sodax.js";
import { type LeverageAction, checkLeverageOn, leverageRefusal } from "./families.js";

export const leverageRecords = new Records<IntentRecord>("leverage");

const cancelOf = (record: IntentRecord): LeverageAction =>
  record.operation === "withdraw" ? "cancelWithdraw" : "deposit";

export const LEVERAGE: IntentFlow = {
  product: "leverage",
  records: leverageRecords,
  base: SODAX_LEVERAGE_BASE_URL,
  cancelRefusal: (source, record) => leverageRefusal(source, cancelOf(record)),
  async cancelStep(source, record) {
    checkLeverageOn(source, cancelOf(record));
    const payload = cancelPayload(record.intent);
    // Built without a read: the same intent fails the same way, so a retry only alerts again.
    if (!payload) {
      throw new ActionError("INTERNAL", "Couldn't work out the cancel this vault swap needs.", { retryable: false });
    }
    return source.adapter.message(source, {
      kind: "cancel",
      sender: record.srcAddress,
      hubWallet: record.intent.creator,
      payload,
    });
  },
};
