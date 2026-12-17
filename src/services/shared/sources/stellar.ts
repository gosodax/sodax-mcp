/** Stellar as a swap source. */

import { HEX_64 } from "../../../constants.js";
import { ActionError } from "../errors.js";
import { userActs } from "../recovery.js";
import { nonEvmAdapter } from "./nonEvm.js";

/** What the user is asked once a trustline has too little room: only their wallet can raise it. */
export const TRUSTLINE_QUESTION =
  "Can you raise that trustline limit in your Stellar wallet, then tell me once it's done?";

export const STELLAR = nonEvmAdapter({
  family: "STELLAR",
  txHash: { format: "64 hex characters", spell: text => HEX_64.exec(text)?.[1].toLowerCase() },
  // Its only approval is trustline room, which this server doesn't build.
  notApproved: symbol =>
    new ActionError("SWAP_REJECTED", `The wallet's ${symbol} trustline has too little room for this amount.`, {
      explain: `Their Stellar wallet must raise its ${symbol} trustline limit by the amount sent.`,
      details: { reason: "trustline_room" },
      recovery: userActs(TRUSTLINE_QUESTION),
    }),
});
