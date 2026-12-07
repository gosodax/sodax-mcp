/**
 * What differs by product in the tools that follow it: the argument that names its record, the tools that prepare,
 * track and cancel it. Every list of those tools is read from here, so a product's track or cancel can't be left out
 * of one.
 */

import { ID_FIELD, type Product } from "../../services/shared/errors.js";
import type { ActionToolName } from "../nextAction.js";

interface ProductTools {
  /** The argument that names its record (`ID_FIELD`). */
  field: (typeof ID_FIELD)[Product];
  /** The tools that make its record. */
  prepare: readonly ActionToolName[];
  track: ActionToolName;
  cancel?: ActionToolName;
}

export const PRODUCT_TOOLS = {
  swap: {
    field: ID_FIELD.swap,
    prepare: ["sodax_swap_prepare"],
    track: "sodax_swap_submit_and_track",
    cancel: "sodax_swap_cancel",
  },
  bridge: { field: ID_FIELD.bridge, prepare: ["sodax_bridge_prepare"], track: "sodax_bridge_submit_and_track" },
  leverage: {
    field: ID_FIELD.leverage,
    prepare: ["sodax_leverage_deposit_prepare", "sodax_leverage_withdraw_prepare"],
    track: "sodax_leverage_submit_and_track",
    cancel: "sodax_leverage_cancel",
  },
  // Not an intent: nothing to cancel once the hub ran it.
  moneyMarket: {
    field: ID_FIELD.moneyMarket,
    prepare: [
      "sodax_mm_supply_prepare",
      "sodax_mm_withdraw_prepare",
      "sodax_mm_borrow_prepare",
      "sodax_mm_repay_prepare",
    ],
    track: "sodax_mm_submit_and_track",
  },
} as const satisfies Record<Product, ProductTools>;

/** Track and cancel: called once the user's wallet sent something. */
export const AFTER_SEND: readonly ActionToolName[] = Object.values(PRODUCT_TOOLS).flatMap((tools: ProductTools) =>
  tools.cancel ? [tools.track, tools.cancel] : [tools.track],
);
