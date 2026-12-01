/** Stellar as a swap source. */

import { HEX_64 } from "../../../constants.js";
import { ActionError } from "../errors.js";
import { nonEvmAdapter } from "./nonEvm.js";

export const STELLAR = nonEvmAdapter({
  family: "STELLAR",
  txHash: { format: "64 hex characters", spell: text => HEX_64.exec(text)?.[1].toLowerCase() },
  // Its only approval is trustline room, which this server doesn't build.
  notApproved: symbol =>
    new ActionError("SWAP_REJECTED", `The wallet's ${symbol} trustline has too little room for this amount.`, {
      nextStep: `Tell the user their Stellar wallet must raise its ${symbol} trustline limit by the amount sent, then call sodax_swap_prepare again.`,
      details: { reason: "trustline_room" },
    }),
});
