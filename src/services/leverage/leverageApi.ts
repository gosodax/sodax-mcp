/**
 * The leverage-yield API routes only a vault deposit or withdraw calls (`/v1/leverage-yield`): the vault reads, the
 * quotes and the builds. Its lifecycle routes are the swap's (`shared/intent/api.ts`, with this base).
 */

import { z } from "zod";
import { SODAX_LEVERAGE_BASE_URL } from "../../constants.js";
import type { PartnerFee } from "../partnerFee.js";
import { ActionError } from "../shared/errors.js";
import { askingAgain, buildCall, call, quoteCall, wirePartnerFee } from "../shared/intent/api.js";
import { type Approval, type BuiltIntent, UINT, approvalSchema, builtIntentSchema } from "../shared/intent/types.js";
import { ask } from "../shared/recovery.js";

const uint = () => z.string().regex(UINT);
// A signed integer: the net APR can be negative.
const int = () => z.string().regex(/^-?\d+$/);

const effectiveAprSchema = z.object({
  supplyAprRay: uint(),
  borrowAprRay: uint(),
  targetLtvBps: uint(),
  leverageMultiplierWad: uint(),
  effectiveNetAprRay: int(),
  lsdApr: z.object({ aprRay: uint(), label: z.string(), stale: z.boolean() }),
});

export type EffectiveApr = z.infer<typeof effectiveAprSchema>;

const query = (params: Record<string, string>) => `?${new URLSearchParams(params)}`;

/** The vault's rates at its target LTV, the LSD's staking yield included. All in RAY, but the LTV (bps). */
export const getEffectiveApr = (vault: string) =>
  call(SODAX_LEVERAGE_BASE_URL, effectiveAprSchema, `/apr/effective${query({ vault })}`);

/** One unsigned integer `field` of a vault read. */
async function readUint(path: string, params: Record<string, string>, field: string): Promise<bigint> {
  const read = await call(SODAX_LEVERAGE_BASE_URL, z.object({ [field]: uint() }), `${path}${query(params)}`);
  return BigInt(read[field]);
}

/** Everything the vault holds, in its asset's base units. */
export const getTotalAssets = (vault: string) => readUint("/total-assets", { vault }, "totalAssets");

/** The asset `shares` redeem for now. */
export const previewRedeem = (vault: string, shares: bigint) =>
  readUint("/preview/redeem", { vault, shares: shares.toString() }, "assets");

/** The shares that withdraw `assets` of the asset now. */
export const previewWithdraw = (vault: string, assets: bigint) =>
  readUint("/preview/withdraw", { vault, assets: assets.toString() }, "shares");

/**
 * A deposit takes no `toToken`: a refusal whose ask offers another one (no route, no liquidity) offers another
 * `fromToken`, since the token sent may be what has no path into the vault, at any amount.
 */
function depositAsk(error: unknown): never {
  if (!(error instanceof ActionError)) throw error;
  const { code, message, explain, details, retryable, recovery: asked } = error;
  if (asked?.kind !== "ask" || !asked.fields.some(field => field.name === "toToken")) throw error;
  const recovery = ask("amount", { name: "fromToken", optional: true });
  throw new ActionError(code, message, { explain, details, retryable, recovery });
}

/** Shares for `amount` of a token sent from a chain. */
export const getDepositQuote = (request: {
  vault: string;
  tokenSrc: string;
  tokenSrcChainKey: string;
  amount: bigint;
  partnerFee?: PartnerFee;
}) => quoteCall(SODAX_LEVERAGE_BASE_URL, "/quote/deposit", { ...request }).catch(depositAsk);

/** A token on a chain for `amount` shares, signed from `srcChainKey`. */
export const getWithdrawQuote = (request: {
  vault: string;
  srcChainKey: string;
  tokenDst: string;
  tokenDstChainKey: string;
  amount: bigint;
}) => quoteCall(SODAX_LEVERAGE_BASE_URL, "/quote/withdraw", { ...request });

export interface DepositRequest {
  vault: string;
  srcChainKey: string;
  srcAddress: string;
  inputToken: string;
  inputAmount: bigint;
  minOutputAmount: bigint;
  deadline: string;
  partnerFee?: PartnerFee;
}

export interface WithdrawRequest {
  vault: string;
  srcChainKey: string;
  srcAddress: string;
  dstChainKey: string;
  outputToken: string;
  inputAmount: bigint;
  minOutputAmount: bigint;
  recipient: string;
  deadline: string;
}

const amounts = ({ inputAmount, minOutputAmount }: { inputAmount: bigint; minOutputAmount: bigint }) => ({
  inputAmount: inputAmount.toString(),
  minOutputAmount: minOutputAmount.toString(),
});

/** A deposit-family call (its allowance, its approve, the intent), the body as the three take it. */
function depositCall<T>(schema: z.ZodType<T>, path: string, request: DepositRequest): Promise<T> {
  const { partnerFee, ...rest } = request;
  const body = { ...rest, ...amounts(request), ...wirePartnerFee(partnerFee) };
  const balance = { chain: request.srcChainKey, address: request.srcAddress, token: request.inputToken };
  return buildCall(SODAX_LEVERAGE_BASE_URL, schema, path, body, balance, "leverage").catch(depositAsk);
}

export const buildDeposit = (request: DepositRequest): Promise<BuiltIntent> =>
  depositCall(builtIntentSchema, "/intents/deposit", request);

/** Whether the token sent is already approved for this deposit. */
export async function checkDepositAllowance(request: DepositRequest): Promise<boolean> {
  const { valid } = await depositCall(z.object({ valid: z.boolean() }), "/allowance/check", request);
  return valid;
}

export const buildDepositApprove = (request: DepositRequest): Promise<Approval> =>
  depositCall(approvalSchema, "/approve", request);

/** The withdraw's intent: the shares leave the user's hub wallet, so the wallet holds nothing to read a balance of. */
export async function buildWithdraw(request: WithdrawRequest): Promise<BuiltIntent> {
  return call(SODAX_LEVERAGE_BASE_URL, builtIntentSchema, "/intents/withdraw", {
    ...request,
    ...amounts(request),
  }).catch(error => {
    throw askingAgain(error);
  });
}
