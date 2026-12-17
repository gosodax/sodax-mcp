/** Injective as a swap source. */

import { HEX_64 } from "../../../constants.js";
import { nonEvmAdapter } from "./nonEvm.js";

export const INJECTIVE = nonEvmAdapter({
  family: "INJECTIVE",
  txHash: { format: "64 hex characters", spell: text => HEX_64.exec(text)?.[1].toUpperCase() },
});
