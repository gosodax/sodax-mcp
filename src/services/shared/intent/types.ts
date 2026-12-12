/** The intent and its backend row, as the swap and leverage-yield APIs return them, checked with zod. */

import { z } from "zod";
import { EVM_ADDRESS_PATTERN, EVM_TX_HASH_PATTERN } from "../../../constants.js";
import type { PartnerFee } from "../../partnerFee.js";
import { type EvmTx, evmTxSchema } from "../evmTx.js";

export const UINT = /^\d+$/;
export const HEX_DATA = /^0x[0-9a-fA-F]*$/;
export const evmAddress = z.string().regex(EVM_ADDRESS_PATTERN);

// The 14 intent fields `createIntent` takes, and nothing else: track submits the intent back, and
// the backend refuses unknown keys.
const intentSchema = z.object({
  intentId: z.string().regex(UINT),
  creator: evmAddress,
  inputToken: evmAddress,
  outputToken: evmAddress,
  inputAmount: z.string().regex(UINT),
  minOutputAmount: z.string().regex(UINT),
  deadline: z.string().regex(UINT),
  allowPartialFill: z.boolean(),
  srcChain: z.string().regex(UINT),
  dstChain: z.string().regex(UINT),
  srcAddress: z.string().regex(HEX_DATA),
  dstAddress: z.string().regex(HEX_DATA),
  solver: evmAddress,
  /** The fee envelope: `0x` without a partner fee. */
  data: z.string().regex(HEX_DATA),
});

// The signed tx's shape is the source family's: an EVM one is parsed where it's used (`evmTx.ts`'s `parseEvmTx`).
export const builtIntentSchema = z.object({
  tx: z.unknown(),
  intent: intentSchema,
  relayData: z.object({ address: evmAddress, payload: z.string().regex(HEX_DATA) }),
});
export type BuiltIntent = z.infer<typeof builtIntentSchema>;

export type Intent = BuiltIntent["intent"];

// Non-EVM destinations have their own fill hash formats.
export const FILL_TX_HASH = /^[A-Za-z0-9:_-]{1,128}$/;

// Only what track and cancel act on; `userMessage` and `failureReason` are upstream text and stay out.
// A hash that doesn't look like one is dropped, not passed on.
export const submitTxStatusSchema = z.object({
  data: z.object({
    status: z.string().max(64),
    failedAtStep: z.string().max(64).optional(),
    abandonedAt: z.string().optional(),
    relayedForRefundAt: z.string().optional(),
    intentCancelled: z.boolean().optional(),
    result: z
      .object({
        dstIntentTxHash: z.string().regex(EVM_TX_HASH_PATTERN).optional().catch(undefined),
        fillTxHash: z.string().regex(FILL_TX_HASH).optional().catch(undefined),
        // The intent the service followed for this transaction, once it knows it.
        intent_hash: z.string().regex(EVM_TX_HASH_PATTERN).optional().catch(undefined),
      })
      .optional(),
  }),
});
export type SubmitTxStatus = z.infer<typeof submitTxStatusSchema>["data"];

/** The body the swap API's `/intents`, `/allowance/check` and `/approve` share. */
export interface IntentRequest {
  srcChainKey: string;
  dstChainKey: string;
  inputToken: string;
  outputToken: string;
  inputAmount: bigint;
  minOutputAmount: bigint;
  deadline: string;
  srcAddress: string;
  dstAddress: string;
  partnerFee?: PartnerFee;
}

/** The approve tx, plus a reset to zero first for tokens that require it (USDT-style). */
export interface Approval {
  tx: EvmTx;
  resetTx?: EvmTx;
}

export const approvalSchema = z.object({ tx: evmTxSchema, resetTx: evmTxSchema.optional() });
