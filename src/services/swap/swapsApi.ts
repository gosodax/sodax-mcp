/**
 * The Swaps API over REST (`/v1/swaps`). Not the SDK's SwapsApiService: it retries
 * a 429 at once and drops the response headers, so `Retry-After` would be lost.
 * Responses are checked with zod; failures become errors the agent can act on.
 */

import { HUB_CHAIN_KEY } from "@sodax/types";
import { z } from "zod";
import { EVM_ADDRESS_PATTERN, EVM_TX_HASH_PATTERN, SODAX_SWAPS_BASE_URL } from "../../constants.js";
import { HttpError, fetchJson, fetchJsonOrNull, routeOf } from "../http.js";
import { logger, redact } from "../logger.js";
import type { PartnerFee } from "../partnerFee.js";
import { ActionError, type ActionErrorCode } from "../shared/errors.js";
import { type EvmTx, asEvmTx, evmTxSchema, withoutIds } from "../shared/evmTx.js";
import { type Recovery, ask } from "../shared/recovery.js";

const TIMEOUT_MS = 15_000;
const UINT = /^\d+$/;
const HEX_DATA = /^0x[0-9a-fA-F]*$/;
const evmAddress = z.string().regex(EVM_ADDRESS_PATTERN);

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

// The swap tx's shape is the source family's: an EVM one is parsed where it's used (`evmTx.ts`'s `parseEvmTx`).
const builtIntentSchema = z.object({
  tx: z.unknown(),
  intent: intentSchema,
  relayData: z.object({ address: evmAddress, payload: z.string().regex(HEX_DATA) }),
});
export type BuiltIntent = z.infer<typeof builtIntentSchema>;

export type Intent = BuiltIntent["intent"];

// Non-EVM destinations have their own fill hash formats.
const FILL_TX_HASH = /^[A-Za-z0-9:_-]{1,128}$/;

// Only what track and cancel act on; `userMessage` and `failureReason` are upstream text and stay out.
// A hash that doesn't look like one is dropped, not passed on.
const submitTxStatusSchema = z.object({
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

interface QuoteRequest {
  tokenSrc: string;
  tokenSrcChainKey: string;
  tokenDst: string;
  tokenDstChainKey: string;
  amount: bigint;
  partnerFee?: PartnerFee;
}

/** The body `/intents`, `/allowance/check` and `/approve` share. */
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

/**
 * Output amount for an exact input, in base units of the destination token, and when it was read (ISO). The partner
 * fee is already taken.
 */
export async function getQuote(request: QuoteRequest): Promise<{ amount: bigint; quotedAt: string }> {
  const { amount, partnerFee, ...rest } = request;
  const body = { ...rest, amount: amount.toString(), quoteType: "exact_input", ...wirePartnerFee(partnerFee) };
  const { quotedAmount } = await call(z.object({ quotedAmount: z.string().regex(UINT) }), "/quote", body).catch(
    error => {
      throw askingAgain(error);
    },
  );
  return { amount: BigInt(quotedAmount), quotedAt: new Date().toISOString() };
}

// The hub clock may run a little off ours; anything further off is not a deadline we asked for.
const MAX_CLOCK_SKEW_SEC = 300;
// However the clocks differ, the user needs at least this long to sign and send.
const MIN_TIME_TO_SEND_SEC = 120;

/** A deadline `offsetSeconds` from now on the hub clock (unix seconds). */
export async function getDeadline(offsetSeconds: number): Promise<string> {
  const { deadline } = await call(
    z.object({ deadline: z.string().regex(UINT) }),
    `/deadline?offsetSeconds=${offsetSeconds}`,
  );
  const offBy = Number(deadline) - (Math.floor(Date.now() / 1000) + offsetSeconds);
  if (Math.abs(offBy) > MAX_CLOCK_SKEW_SEC) {
    throw new ActionError("UPSTREAM_UNAVAILABLE", "The swap service returned an unusable deadline.");
  }
  if (!leavesTimeToSend(deadline)) {
    throw new ActionError("DEADLINE_TOO_SHORT", "That deadline leaves too little time to send the swap.");
  }
  return deadline;
}

/** Whether a deadline (unix seconds) still leaves the user time to sign and send. */
export function leavesTimeToSend(deadline: string): boolean {
  return Number(deadline) - Math.floor(Date.now() / 1000) >= MIN_TIME_TO_SEND_SEC;
}

// Refusals another amount or token may get past, where a swap is about to be prepared: never after a send.
const ASK_AGAIN: Partial<Record<string, Recovery>> = {
  no_route: ask("amount", { name: "toToken", optional: true }),
  no_liquidity: ask("amount", { name: "toToken", optional: true }),
  amount_too_large: ask("amount", { name: "toToken", optional: true }),
};

/** A quote's or a build's refusal, with what to ask the user for where another amount or token may pass. */
function askingAgain(error: unknown): unknown {
  if (!(error instanceof ActionError) || error.recovery) return error;
  const recovery = error.code === "AMOUNT_TOO_LOW" ? ask("amount") : ASK_AGAIN[String(error.details?.reason)];
  if (!recovery) return error;
  const { code, message, explain, details, retryable } = error;
  return new ActionError(code, message, { explain, details, retryable, recovery });
}

/** An /intents-family call. One that can't build from this wallet points at the read of its balance. */
async function intentCall<T>(schema: z.ZodType<T>, path: string, request: IntentRequest): Promise<T> {
  try {
    return await call(schema, path, intentBody(request));
  } catch (error) {
    if (!(error instanceof ActionError) || error.details?.reason !== "wallet_cannot_build") throw askingAgain(error);
    const balance = { chain: request.srcChainKey, address: request.srcAddress, token: request.inputToken };
    const { code, message, explain, details, retryable } = error;
    throw new ActionError(code, message, {
      explain,
      details,
      retryable,
      recovery: { kind: "call", target: { tool: "balance", args: balance } },
    });
  }
}

export async function buildIntent(request: IntentRequest): Promise<BuiltIntent> {
  return intentCall(builtIntentSchema, "/intents", request);
}

/** Whether the source token is already approved for this swap (always true for a native token). */
export async function checkAllowance(request: IntentRequest): Promise<boolean> {
  const { valid } = await intentCall(z.object({ valid: z.boolean() }), "/allowance/check", request);
  return valid;
}

/** The approve tx, plus a reset to zero first for tokens that require it (USDT-style). */
export interface Approval {
  tx: EvmTx;
  resetTx?: EvmTx;
}

export async function buildApprove(request: IntentRequest): Promise<Approval> {
  return intentCall(z.object({ tx: evmTxSchema, resetTx: evmTxSchema.optional() }), "/approve", request);
}

/** The token list, unchecked: the catalog checks it. Fails like any other Swaps API call. */
export function getSwapTokens(): Promise<unknown> {
  return send("/tokens", undefined, fetchJson);
}

/** The backend's record of a submitted swap, or `null` if it has none. Keyless. */
export async function getSubmitTxStatus(txHash: string, srcChainKey: string): Promise<SubmitTxStatus | null> {
  const query = new URLSearchParams({ txHash, srcChainKey });
  const status = await callOrNull(submitTxStatusSchema, `/submit-tx/status?${query}`);
  return status?.data ?? null;
}

/** Hands a mined deposit to the backend, which relays it and posts it to the solver. Idempotent per tx. */
export async function submitTx(body: {
  txHash: string;
  srcChainKey: string;
  walletAddress: string;
  intent: Intent;
  /** The relay payload, not the `relayData` object. */
  relayData: string;
}): Promise<"inserted" | "duplicate"> {
  const schema = z.object({
    success: z.boolean(),
    data: z.object({ status: z.enum(["inserted", "duplicate"]) }).optional(),
  });
  const { success, data } = await call(schema, "/submit-tx", body);
  if (!success || !data) {
    throw new ActionError("UPSTREAM_UNAVAILABLE", "The SODAX swap service didn't accept the swap for processing.");
  }
  return data.status;
}

const packetSchema = z.object({
  status: z.literal("executed"),
  dstChainId: z.union([z.number(), z.string()]),
  dstTxHash: z.string().regex(FILL_TX_HASH),
});
// Under this server's own timeout: the route waits on the relay for as long as it's told.
const PACKET_WAIT_MS = 8_000;

/**
 * The relay packet that carries a filled swap from the hub to `dstChainKey`, once the relay delivered it; anything
 * else fails (a wait that ran out is a 504). The route is moving from the hub's chain key (the fill's own chain) to
 * the destination's: a service that refuses the hub's (400) is asked with the destination's. Asked the other way
 * round, a service not moved yet waits out its whole timeout. A refusal of the destination's own key fails as
 * SWAP_REJECTED: that key is unknown there, or one fill paid that chain out more than once (422).
 */
export function getSolvedPacket(fillTxHash: string, dstChainKey: string): Promise<z.infer<typeof packetSchema>> {
  const ask = (chainId: string) =>
    call(packetSchema, "/intents/packet", { chainId, fillTxHash, timeout: PACKET_WAIT_MS });
  return ask(HUB_CHAIN_KEY).catch((error: unknown) => {
    if (error instanceof ActionError && error.code === "SWAP_REJECTED") return ask(dstChainKey);
    throw error;
  });
}

/** The unsigned cancel tx for an intent, from its source chain. */
export async function buildCancel(srcChainKey: string, intent: Intent): Promise<EvmTx> {
  const { tx } = await call(z.object({ tx: evmTxSchema }), "/intents/cancel", { srcChainKey, intent });
  return tx;
}

/**
 * Asks the relay to carry a mined spoke tx to the hub; `chainId` is the relay id (an intent's `srcChain`).
 * Through the Swaps API, not the relay itself (`relay.ts`), so the caller's key and limits apply (ADR §Cancel).
 * `data` is the relay data the tx committed only the hash of (Solana), which the relay can't read from the chain.
 */
export async function relaySpokeTx(
  chainId: string,
  txHash: string,
  data?: { address: string; payload: string },
): Promise<boolean> {
  const schema = z.object({ result: z.object({ success: z.boolean() }) });
  const { result } = await call(schema, "/intents/submit", { chainId, txHash, ...(data && { data }) });
  return result.success;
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

function wirePartnerFee(partnerFee?: PartnerFee): { partnerFee?: { address: string; percentage: number } } {
  return partnerFee ? { partnerFee: { address: partnerFee.address, percentage: partnerFee.bps } } : {};
}

// Output and input differ for a schema with `.catch()`; what comes in is unchecked JSON either way.
type Schema<T> = z.ZodType<T, z.ZodTypeDef, unknown>;

async function call<T>(schema: Schema<T>, path: string, body?: unknown): Promise<T> {
  return parse(schema, path, await send(path, body, fetchJson));
}

/** Like `call`, but a 404 is `null`. */
async function callOrNull<T>(schema: Schema<T>, path: string): Promise<T | null> {
  const raw = await send(path, undefined, fetchJsonOrNull);
  return raw === null ? null : parse(schema, path, raw);
}

async function send(path: string, body: unknown, fetcher: typeof fetchJsonOrNull): Promise<unknown> {
  try {
    const options = { method: body === undefined ? "GET" : "POST", body, timeout: TIMEOUT_MS };
    return await fetcher<unknown>(`${SODAX_SWAPS_BASE_URL}${path}`, options);
  } catch (error) {
    throw toActionError(error, urlTemplate(path));
  }
}

function parse<T>(schema: Schema<T>, path: string, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    logger.error({ "url.template": urlTemplate(path) }, "Unexpected Swaps API response");
    throw new ActionError("UPSTREAM_UNAVAILABLE", "The SODAX swap service returned an unexpected response.");
  }
  return parsed.data;
}

interface Refusal {
  code: ActionErrorCode;
  message: string;
  explain?: string;
  /** Which of SWAP_REJECTED's refusals, for the agent and the logs. */
  reason?: "no_route" | "no_liquidity" | "amount_too_large" | "wallet_cannot_build";
}

/** A refusal a smaller amount or another token may get past. */
const tryOther = (message: string, reason: NonNullable<Refusal["reason"]>): Refusal => ({
  code: "SWAP_REJECTED",
  message,
  explain: "A smaller amount or another token may get past it.",
  reason,
});
const NO_ROUTE = tryOther("No route was found for this pair at this amount.", "no_route");
const NO_LIQUIDITY = tryOther("There isn't enough liquidity for this pair at this amount.", "no_liquidity");

// Upstream codes with a reason the agent can act on: the solver's (the SDK's SolverIntentErrorCode), -23, and the
// SDK's string codes the backend passes on (its swaps error-mapper).
const REFUSALS = new Map<number | string, Refusal>([
  // What the live solver answers for "no path", which the SDK names -4.
  [-1, NO_ROUTE],
  [-4, NO_ROUTE],
  [-5, NO_LIQUIDITY],
  // Also the SDK's QUOTE_NOT_FOUND, but only the solver's execute returns that, and nothing here calls it.
  [-8, NO_LIQUIDITY],
  [-14, tryOther("The amount is too large for the swap service to quote.", "amount_too_large")],
  [-23, { code: "AMOUNT_TOO_LOW", message: "The amount is too small for the swap service to quote." }],
  // `/intents` couldn't build the source tx for this wallet: on Sui too little of the coin, on Stellar or Injective no
  // account yet (live answers, 2026-11-19). sodax_get_balance says which.
  [
    "INTENT_CREATION_FAILED",
    {
      code: "SWAP_REJECTED",
      message: "The swap service couldn't build this swap from that wallet.",
      reason: "wallet_cannot_build",
      explain: "The wallet must hold the amount plus fees on the source chain.",
    },
  ],
]);

// The route as the "Upstream call" record names it, so one query finds both.
const urlTemplate = (path: string) => routeOf(new URL(`${SODAX_SWAPS_BASE_URL}${path}`).pathname);

function toActionError(error: unknown, route: string): ActionError {
  if (!(error instanceof HttpError)) {
    logger.warn({ err: error, "url.template": route }, "Swaps API call failed");
    return new ActionError("UPSTREAM_UNAVAILABLE", "The SODAX swap service is unavailable.");
  }
  // The status, code and reason go to the log, not to the agent: upstream text isn't ours to pass on.
  const { status, apiCode, apiMessage } = error;
  // The code is upstream data of any shape; only a short scalar is worth a log field.
  const code =
    typeof apiCode === "number" || (typeof apiCode === "string" && apiCode.length <= 64) ? apiCode : undefined;
  // Upstream text may quote a URL, a key or the request it refused: what reads like an id is masked, the reason stays.
  logger.warn(
    {
      "url.template": route,
      "http.response.status_code": status,
      "upstream.code": code,
      "upstream.message": apiMessage && withoutIds(redact(apiMessage)),
    },
    "Swaps API call failed",
  );
  if (status === 401 || status === 403) {
    return new ActionError("API_KEY_REQUIRED", "The swap service needs a valid SODAX API key.");
  }
  if (status === 429) {
    return new ActionError("RATE_LIMITED", "The swap service is rate-limiting these requests.", {
      details: { retryAfterSec: error.retryAfterSec ?? 60 },
    });
  }
  // The service holds this transaction with another intent or relay payload: the first submission stands.
  if (status === 409) {
    return new ActionError(
      "SWAP_REJECTED",
      "This transaction was already submitted to the swap service with other swap data.",
      {
        details: { reason: "submitted_differently" },
      },
    );
  }
  // Only these two say something about the swap itself; a 404 or 408 is the service's problem.
  if (status === 400 || status === 422) {
    const refusal = code === undefined ? undefined : REFUSALS.get(code);
    if (refusal) {
      const { code: refused, message, explain, reason } = refusal;
      return new ActionError(refused, message, { explain, ...(reason && { details: { reason } }) });
    }
    return new ActionError("SWAP_REJECTED", "The swap service refused this swap.", { details: { reason: "rejected" } });
  }
  return new ActionError("UPSTREAM_UNAVAILABLE", "The SODAX swap service is unavailable.");
}
