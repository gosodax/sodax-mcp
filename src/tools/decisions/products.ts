/**
 * What differs by product in the tools that follow it: the argument that names its record, the tools that prepare,
 * track and cancel it. Every list of those tools is read from here, so a product's track or cancel can't be left out
 * of one.
 */

import type { Product } from "../../services/shared/errors.js";
import type { ActionToolName } from "../nextAction.js";

interface ProductTools {
  /** The argument that names its record. */
  field: "quoteId" | "bridgeId";
  /** The tools that make its record. */
  prepare: readonly ActionToolName[];
  track: ActionToolName;
  cancel?: ActionToolName;
}

export const PRODUCT_TOOLS = {
  swap: {
    field: "quoteId",
    prepare: ["sodax_swap_prepare"],
    track: "sodax_swap_submit_and_track",
    cancel: "sodax_swap_cancel",
  },
  bridge: { field: "bridgeId", prepare: ["sodax_bridge_prepare"], track: "sodax_bridge_submit_and_track" },
  leverage: {
    field: "quoteId",
    prepare: ["sodax_leverage_deposit_prepare", "sodax_leverage_withdraw_prepare"],
    track: "sodax_leverage_submit_and_track",
    cancel: "sodax_leverage_cancel",
  },
} as const satisfies Record<Product, ProductTools>;

/** Track and cancel: called once the user's wallet sent something. */
export const AFTER_SEND: readonly ActionToolName[] = Object.values(PRODUCT_TOOLS).flatMap((tools: ProductTools) =>
  tools.cancel ? [tools.track, tools.cancel] : [tools.track],
);
