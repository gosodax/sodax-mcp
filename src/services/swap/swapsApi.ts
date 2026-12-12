/**
 * The Swaps API routes only a swap calls (`/v1/swaps`): its quote and its builds. The lifecycle
 * routes it shares with the leverage-yield API (deadline, submit-tx, its status, the packet, the relay) are
 * `shared/intent/api.ts`'s.
 */

import { z } from "zod";
import { SODAX_SWAPS_BASE_URL } from "../../constants.js";
import type { PartnerFee } from "../partnerFee.js";
import { type EvmTx, evmTxSchema } from "../shared/evmTx.js";
import { buildCall, call, quoteCall, wirePartnerFee } from "../shared/intent/api.js";
import {
  type Approval,
  type BuiltIntent,
  type Intent,
  type IntentRequest,
  approvalSchema,
  builtIntentSchema,
} from "../shared/intent/types.js";

interface QuoteRequest {
  tokenSrc: string;
  tokenSrcChainKey: string;
  tokenDst: string;
  tokenDstChainKey: string;
  amount: bigint;
  partnerFee?: PartnerFee;
}

/** The token received for an exact input (`quoteCall`). */
export const getQuote = (request: QuoteRequest) => quoteCall(SODAX_SWAPS_BASE_URL, "/quote", { ...request });

/** An /intents-family call. One that can't build from this wallet points at the read of its balance. */
function intentCall<T>(schema: z.ZodType<T>, path: string, request: IntentRequest): Promise<T> {
  const balance = { chain: request.srcChainKey, address: request.srcAddress, token: request.inputToken };
  return buildCall(SODAX_SWAPS_BASE_URL, schema, path, intentBody(request), balance);
}

export async function buildIntent(request: IntentRequest): Promise<BuiltIntent> {
  return intentCall(builtIntentSchema, "/intents", request);
}

/** Whether the source token is already approved for this swap (always true for a native token). */
export async function checkAllowance(request: IntentRequest): Promise<boolean> {
  const { valid } = await intentCall(z.object({ valid: z.boolean() }), "/allowance/check", request);
  return valid;
}

export async function buildApprove(request: IntentRequest): Promise<Approval> {
  return intentCall(approvalSchema, "/approve", request);
}

/** The unsigned cancel tx for an intent, from its source chain. */
export async function buildCancel(srcChainKey: string, intent: Intent): Promise<EvmTx> {
  const { tx } = await call(SODAX_SWAPS_BASE_URL, z.object({ tx: evmTxSchema }), "/intents/cancel", {
    srcChainKey,
    intent,
  });
  return tx;
}

function intentBody(request: IntentRequest): Record<string, unknown> {
  const { inputAmount, minOutputAmount, partnerFee, ...rest } = request;
  return {
    ...rest,
    inputAmount: inputAmount.toString(),
    minOutputAmount: minOutputAmount.toString(),
    allowPartialFill: false,
    ...wirePartnerFee(partnerFee),
  };
}
