/** An unsigned EVM tx as the SODAX APIs return it, and upstream text with what reads like an id masked. */

import { z } from "zod";
import { EVM_ADDRESS_PATTERN } from "../../constants.js";
import { ActionError } from "./errors.js";

const UINT = /^\d+$/;
const HEX_DATA = /^0x[0-9a-fA-F]*$/;
const evmAddress = z.string().regex(EVM_ADDRESS_PATTERN);

export const evmTxSchema = z.object({
  from: evmAddress,
  to: evmAddress,
  value: z.string().regex(UINT),
  data: z.string().regex(HEX_DATA),
});

export type EvmTx = z.infer<typeof evmTxSchema>;

/** The Swaps API's swap tx, if it's an EVM one. */
export function asEvmTx(tx: unknown): EvmTx | undefined {
  const parsed = evmTxSchema.safeParse(tx);
  return parsed.success ? parsed.data : undefined;
}

/** The Swaps API's swap tx from an EVM source; any other shape is a swap it built wrong. */
export function parseEvmTx(tx: unknown): EvmTx {
  const evmTx = asEvmTx(tx);
  if (!evmTx) throw new ActionError("UPSTREAM_UNAVAILABLE", "The SODAX swap service returned an unexpected response.");
  return evmTx;
}

/** Hex values, and long runs of letters and digits (base58, bech32, NEAR implicit), as in a masked `url.template`. */
export const withoutIds = (text: string) => text.replace(/0x[0-9a-f]{6,}|\b[a-z0-9]{24,}\b/gi, "*");
