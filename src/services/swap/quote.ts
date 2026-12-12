/**
 * Quote a swap and, given the sender's address, build the transactions to sign.
 * Returns structure only; the tool words a quote's next step (an input error carries its own).
 *
 * Nothing here signs, holds funds or submits anything: the user's wallet sends
 * the steps, and the quote's record is what tracking later submits.
 */

import { ZERO_ADDRESS_PATTERN, sameHex as same } from "../../constants.js";
import { logger } from "../logger.js";
import type { PartnerFee } from "../partnerFee.js";
import { chainRead, configDisagrees, isHubSource, logRelayData, sourceChainFor } from "../shared/chain.js";
import { type RecipientCheck, checkRecipient } from "../shared/destination.js";
import { ActionError, type Product } from "../shared/errors.js";
import { ask, callAgain, pickOr } from "../shared/recovery.js";
import { checkAddress, resolveExactly } from "../shared/resolver.js";
import { type AddressField, EVM_BURN_ADDRESS, addressesNeeded, resolveSide } from "../shared/sides.js";
import { swapMismatch } from "../shared/sources/evm.js";
import type { Batch, SourceChain, Step } from "../shared/sources/types.js";
import { type CatalogChain, type CatalogToken, type TokenCatalog, canUseAs } from "../shared/tokens.js";
import { formatUnits, parseUnits } from "../shared/units.js";
import { usdValue } from "../shared/usd.js";
import {
  createIntentPayload,
  encodeRecipient,
  intentChainId,
  intentHash,
  isHubChain,
  packagedToken,
  stellarRecipientCheckable,
  userHubWallet,
} from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { getSwapCatalog } from "./catalog.js";
import { swapRecords } from "./records.js";
import { SWAP_KEEP_MS } from "./status.js";
import {
  type BuiltIntent,
  type IntentRequest,
  buildApprove,
  buildIntent,
  checkAllowance,
  getDeadline,
  getQuote,
  leavesTimeToSend,
} from "./swapsApi.js";

export interface QuoteInput {
  fromChain: string;
  fromToken: string;
  toChain: string;
  toToken: string;
  amount: string;
  fromAddress?: string;
  toAddress?: string;
  /** A prepared quote's, like its deadline; a price has neither. */
  slippageBps?: number;
  deadlineMinutes?: number;
  /** Set by the tool: `price` builds and holds nothing; `prepare` needs the addresses. */
  mode: "price" | "prepare";
}

export const DEFAULT_DEADLINE_MINUTES = 15;
export const DEFAULT_SLIPPAGE_BPS = 100;

interface Side {
  chain: ChainInfo;
  symbol: string;
  address: string;
}

interface QuoteSummary {
  from: Side & { amount: string };
  to: Side & { expectedAmount: string };
  partnerFee?: { bps: number; amount: string; symbol: string };
  /** The amount sent in USD (2 decimals), or null when no recent price is known. */
  usdValue: string | null;
  /** The expected amount received in USD, likewise. */
  usdOut: string | null;
  /** ISO time the solver's price was read. */
  quotedAt: string;
}

export type SwapQuote =
  | (QuoteSummary & {
      status: "price";
      /** What sodax_swap_prepare needs besides this call's arguments. */
      prepareNeeds: AddressField[];
    })
  | (QuoteSummary & {
      status: "ready";
      /** The least the intent lets a solver deliver: the expected amount less the slippage. */
      to: { minimumAmount: string };
      slippageBps: number;
      quoteId: string;
      /** The hub's id of the intent, for `GET /intent/:intentHash` and the logs. */
      intentHash: string;
      /** ISO time; the swap step must be mined, and tracked, before it. */
      expiresAt: string;
      /** Seconds from now to `expiresAt`, for agents that can't do time arithmetic. */
      expiresInSec: number;
      fromAddress: string;
      toAddress: string;
      checks: { balance: "not_checked"; recipient: RecipientCheck };
      steps: Step[];
      batch?: Batch;
    });

// The least share of the input's market value (net of the partner fee) a quote's output may be worth.
const MIN_MARKET_SHARE = 0.9;
// The swap service doesn't say how much it needs; swaps worth this much in USD are usually quoted.
const USUAL_MIN_USD = 1.5;

/**
 * AMOUNT_TOO_LOW names an amount of the token worth about USUAL_MIN_USD, offered to the user as the one choice, so
 * the agent asks once instead of guessing. Unpriced, or already worth that much, it stays the plain ask for an amount.
 */
function suggestAmount(
  error: ActionError,
  token: { decimals: number; symbol: string },
  amount: bigint,
  usd: number | null,
): ActionError {
  if (usd === null || usd <= 0 || usd >= USUAL_MIN_USD) return error;
  const base = BigInt(Math.ceil((USUAL_MIN_USD / usd) * Number(amount)));
  // Up to three significant digits, so the agent quotes a round figure.
  const step = 10n ** BigInt(Math.max(base.toString().length - 3, 0));
  const suggestedAmount = formatUnits(((base + step - 1n) / step) * step, token.decimals);
  const label = `${suggestedAmount} ${token.symbol}`;
  return new ActionError("AMOUNT_TOO_LOW", error.message, {
    explain: `The swap service usually quotes swaps worth about $${USUAL_MIN_USD} or more: ${label} is about that.`,
    details: { suggestedAmount, symbol: token.symbol },
    recovery: pickOr("amount", [{ label, args: { amount: suggestedAmount } }], `Do you want to swap ${label} instead?`),
  });
}

/**
 * A deadline too short to send by: once more at the default if the user asked for less (which this can't return
 * twice), else the builds are what's slow, and a retry won't help.
 */
function tooShort(error: unknown, deadlineMinutes: number | undefined): unknown {
  if (!(error instanceof ActionError) || error.code !== "DEADLINE_TOO_SHORT") return error;
  if (deadlineMinutes !== undefined && deadlineMinutes < DEFAULT_DEADLINE_MINUTES) {
    return new ActionError(error.code, error.message, {
      details: error.details,
      recovery: callAgain({ set: { deadlineMinutes: DEFAULT_DEADLINE_MINUTES } }),
    });
  }
  return new ActionError(error.code, error.message, {
    explain:
      "Preparing took too long to leave time to send it: the swap service is slow right now, and a later try may pass.",
    details: error.details,
    recovery: { kind: "end" },
  });
}

export async function quoteSwap(input: QuoteInput, partnerFee?: PartnerFee): Promise<SwapQuote> {
  const catalog = await getSwapCatalog();
  const from = resolveSide(catalog, input.fromChain, input.fromToken, "from");
  const to = resolveSide(catalog, input.toChain, input.toToken, "to");
  // Only a chain track can follow the swap from: nothing else would submit it. The chain id and swap
  // contract are pinned from the SDK config.
  const source = sourceChainFor(catalog, from.chain);
  const { swapContract } = source;
  // Five EVM chains share one asset manager, so the live chain id must agree with the pinned one.
  if (source.chainId !== undefined && from.config.chainId !== source.chainId) {
    throw configDisagrees(from.chain.key, "chainId");
  }
  // An EVM sender's address is theirs on an EVM destination too; any other pair needs the recipient given.
  const defaultsToSender = to.config.type === "EVM" && source.adapter.family === "EVM";

  const amount = parseUnits(input.amount, from.token.decimals);
  const fromAddress = input.fromAddress
    ? checkAddress(input.fromAddress, from.chain, "fromAddress", "swap")
    : undefined;
  if (fromAddress !== undefined) source.adapter.checkSender?.(fromAddress);
  const toAddress = input.toAddress
    ? checkAddress(input.toAddress, to.chain, "toAddress", "swap")
    : defaultsToSender
      ? fromAddress
      : undefined;
  // The recipient the swap ends with, the sender's own address included: a placeholder sender pays the burn address.
  if (toAddress !== undefined && to.config.type === "EVM" && same(toAddress, EVM_BURN_ADDRESS)) {
    const field = input.toAddress ? "toAddress" : "fromAddress";
    throw new ActionError("INVALID_ADDRESS", `That address burns whatever it receives on ${to.chain.name}.`, {
      details: { field },
      recovery: ask(field),
    });
  }
  const missing: AddressField[] = [];
  if (!fromAddress) missing.push("fromAddress");
  if (!toAddress && !defaultsToSender) missing.push("toAddress");
  if (input.mode === "prepare" && missing.length > 0) throw addressesNeeded(missing, from.chain, to.chain, "swap");
  // Only a prepare reserves room, so watching a price can't use up the key's open quotes.
  const ready = input.mode === "prepare" && fromAddress !== undefined && toAddress !== undefined;
  const { probe } = source.adapter;
  // Before any upstream call, so a prepare refused for a full store costs nothing.
  if (ready) await swapRecords.checkRoom();

  const usdSent = usdValue(from.token.hubAsset, formatUnits(amount, from.token.decimals));
  const [{ amount: quoted, quotedAt }, deadline, usd] = await Promise.all([
    getQuote({
      tokenSrc: from.token.address,
      tokenSrcChainKey: from.chain.key,
      tokenDst: to.token.address,
      tokenDstChainKey: to.chain.key,
      amount,
      partnerFee,
    }).catch(async (error: unknown) => {
      throw error instanceof ActionError && error.code === "AMOUNT_TOO_LOW"
        ? suggestAmount(error, from.token, amount, await usdSent)
        : error;
    }),
    ready
      ? getDeadline((input.deadlineMinutes ?? DEFAULT_DEADLINE_MINUTES) * 60).catch(error => {
          throw tooShort(error, input.deadlineMinutes);
        })
      : undefined,
    usdSent,
    // A dead source RPC fails the quote before any steps, not the track after the user has sent them: where building
    // the swap doesn't read the chain, the source reads it first.
    ready && probe ? chainRead(from.chain, () => probe(from.chain.key)) : undefined,
  ]);
  // The intent's floor, a prepared quote's alone: a price holds nothing to one.
  const slippageBps = input.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const minOutput = (quoted * BigInt(10_000 - slippageBps)) / 10_000n;
  if ((input.mode === "prepare" ? minOutput : quoted) === 0n) {
    const what = input.mode === "prepare" ? "the minimum received" : "the amount received";
    const error = new ActionError("AMOUNT_TOO_LOW", `The amount is too small: ${what} would be zero.`, {
      recovery: ask("amount"),
    });
    throw suggestAmount(error, from.token, amount, usd);
  }
  const fee = partnerFee ? (amount * BigInt(partnerFee.bps)) / 10_000n : 0n;
  // The solver's amount passes through the Swaps API unchecked. The oracle was just read, so no added wait.
  const usdOut = await usdValue(to.token.hubAsset, formatUnits(quoted, to.token.decimals));
  const usdNet = usd === null ? null : usd * (1 - (partnerFee?.bps ?? 0) / 10_000);
  if (usdNet !== null && usdOut !== null && usdOut < usdNet * MIN_MARKET_SHARE) {
    logger.warn(
      {
        "chain.key": from.chain.key,
        "dst_chain.key": to.chain.key,
        "token.address": from.token.address,
        "dst_token.address": to.token.address,
      },
      "A swap quote is off market",
    );
    throw new ActionError("PRICE_OFF_MARKET", "The quoted amount is worth far less than the amount sent.", {
      explain:
        "So the swap wasn't prepared (error.usdValue sent, error.usdOut received). On a small swap, fixed fees (to Bitcoin, for one) can cost this much: a larger amount may quote fairly, or a later try.",
      details: { field: "amount", chainKey: from.chain.key, usdValue: usd?.toFixed(2), usdOut: usdOut.toFixed(2) },
      recovery: ask("amount"),
    });
  }

  const summary: QuoteSummary = {
    from: { ...describe(from), amount: formatUnits(amount, from.token.decimals) },
    to: { ...describe(to), expectedAmount: formatUnits(quoted, to.token.decimals) },
    usdValue: usd?.toFixed(2) ?? null,
    usdOut: usdOut?.toFixed(2) ?? null,
    quotedAt,
    ...(partnerFee && {
      partnerFee: { bps: partnerFee.bps, amount: formatUnits(fee, from.token.decimals), symbol: from.token.symbol },
    }),
  };

  if (!ready || deadline === undefined) return { status: "price", ...summary, prepareNeeds: missing };
  const minimumAmount = formatUnits(minOutput, to.token.decimals);

  // The live chain config must agree with the pinned swap contract and, on a spoke, connection: the SDK builds with
  // the pinned ones, and a deposit to a contract SODAX has moved from wouldn't be relayed.
  const live = from.config;
  if (!agrees(live.swapContract, swapContract)) throw configDisagrees(from.chain.key, "swapContract");
  if (source.kind === "spoke" && !agrees(live.connection, source.connection)) {
    throw configDisagrees(from.chain.key, "connection");
  }

  const recipient = await checkRecipient({
    product: "swap",
    chainKey: to.chain.key,
    chainType: to.config.type,
    chainName: to.chain.name,
    token: to.token,
    address: toAddress,
    amount: quoted,
  });
  const request: IntentRequest = {
    srcChainKey: from.chain.key,
    dstChainKey: to.chain.key,
    inputToken: from.token.address,
    outputToken: to.token.address,
    inputAmount: amount,
    minOutputAmount: minOutput,
    deadline,
    srcAddress: fromAddress,
    dstAddress: toAddress,
    partnerFee,
  };
  // A native token needs no approval. The hub wallet is looked up to check the intent's creator.
  const [built, approved, hubWallet] = await Promise.all([
    buildIntent(request),
    from.token.isNative || checkAllowance(request),
    userHubWallet(from.chain.key, fromAddress).catch(() => {
      throw new ActionError("UPSTREAM_UNAVAILABLE", "Couldn't look up the user's SODAX hub wallet.");
    }),
  ]);
  const want = { from: from.token, to: to.token, fee, hubWallet };
  const intentMismatch = findIntentMismatch(request, source, want, built);
  if (intentMismatch) throw swapMismatch(request, intentMismatch, built.tx);
  const prepared = await source.adapter.prepareSwap(
    { ...source, chain: from.chain },
    { request, built, approved, symbol: from.token.symbol, decimals: from.token.decimals, buildApprove },
  );
  // The builds above can take most of a minute, which a short deadline can't spare.
  if (!leavesTimeToSend(deadline)) {
    throw tooShort(
      new ActionError("DEADLINE_TOO_SHORT", "Preparing the swap left too little time to send it."),
      input.deadlineMinutes,
    );
  }

  // Kept past the deadline, so a swap sent near it is still followed to its fill, its refund or its cancel.
  const { id: quoteId } = await swapRecords.put(
    {
      srcChainKey: request.srcChainKey,
      dstChainKey: request.dstChainKey,
      srcAddress: request.srcAddress,
      intent: built.intent,
      relayData: built.relayData,
      minimumReceived: { amount: minimumAmount, symbol: to.token.symbol, chainName: to.chain.name },
    },
    Number(deadline) * 1000 + SWAP_KEEP_MS,
  );
  logRelayData(source, { "chain.key": from.chain.key, "quote.id": quoteId }, built.relayData);
  return {
    status: "ready",
    ...summary,
    to: { ...summary.to, minimumAmount },
    slippageBps,
    quoteId,
    intentHash: intentHash(built.intent),
    expiresAt: new Date(Number(deadline) * 1000).toISOString(),
    expiresInSec: Math.max(0, Math.floor(Number(deadline) - Date.now() / 1000)),
    fromAddress,
    toAddress,
    checks: { balance: "not_checked", recipient },
    ...prepared,
  };
}

/** A live config address agrees with the pinned one: the same, or none given; one that isn't an address (`null`) never. */
const agrees = (live: string | null | undefined, pinned: string) =>
  live === undefined || (live !== null && sameConfigAddress(live, pinned));

/** One config address however it's spelled: each `0x` hex part (an EVM address, a Sui id) in any case, any padding. */
function sameConfigAddress(a: string, b: string): boolean {
  const spelling = (address: string) =>
    address
      .split("::")
      .map(part => (/^0x[0-9a-f]+$/i.test(part) ? `0x${BigInt(part).toString(16)}` : part))
      .join("::");
  return spelling(a) === spelling(b);
}

function describe({ chain, token }: { chain: ChainInfo; token: CatalogToken }): Side {
  return { chain, symbol: token.symbol, address: token.address };
}

/** A token as an intent names it: a hub token (native S included) as is, else by its hub asset. */
const intentToken = (chainKey: string, token: CatalogToken) => (isHubChain(chainKey) ? token.address : token.hubAsset);

/** A value as a 32-byte ABI word (hex, no prefix). */
const word = (value: bigint | string) =>
  (typeof value === "bigint" ? value.toString(16) : value.replace(/^0x/, "")).toLowerCase().padStart(64, "0");

/** What the intent must hold besides the request: the tokens as quoted, the partner fee, the user's hub wallet. */
interface IntentWant {
  from: CatalogToken;
  to: CatalogToken;
  fee: bigint;
  hubWallet: string;
}

/**
 * The intent the Swaps API built must be the one quoted; names the first check that fails. Its JSON must say what
 * was asked (input net of the partner fee, minimum, deadline, chains, tokens, recipient and sender as the SDK
 * encodes them, fee envelope, no partial fill, any solver), be created by the user's own hub wallet, and come with
 * the relay payload the SDK builds for it, which is what the user's hub wallet runs.
 */
function findIntentMismatch(
  request: IntentRequest,
  source: SourceChain,
  want: IntentWant,
  built: BuiltIntent,
): string | undefined {
  const { intent, relayData } = built;
  const { partnerFee, srcChainKey } = request;
  // The fee envelope: `0x01`, the fee and the receiver, or `0x` without a fee.
  const feeData = partnerFee ? `0x01${word(want.fee)}${word(partnerFee.address)}` : "0x";
  const recipient = encodeRecipient(request.dstChainKey, request.dstAddress);
  const sender = encodeRecipient(srcChainKey, request.srcAddress);
  const payload = createIntentPayload(intent, isHubSource(source));
  const checks: [string, boolean][] = [
    ["inputAmount", intent.inputAmount === (request.inputAmount - want.fee).toString()],
    ["minOutputAmount", intent.minOutputAmount === request.minOutputAmount.toString()],
    ["deadline", intent.deadline === request.deadline],
    ["srcChain", intent.srcChain === intentChainId(srcChainKey)],
    ["dstChain", intent.dstChain === intentChainId(request.dstChainKey)],
    ["inputToken", same(intent.inputToken, intentToken(srcChainKey, want.from))],
    ["outputToken", same(intent.outputToken, intentToken(request.dstChainKey, want.to))],
    ["dstAddress", recipient !== undefined && same(intent.dstAddress, recipient)],
    ["srcAddress", sender !== undefined && same(intent.srcAddress, sender)],
    ["feeData", intent.data.toLowerCase() === feeData],
    ["allowPartialFill", intent.allowPartialFill === false],
    ["solver", ZERO_ADDRESS_PATTERN.test(intent.solver)],
    ["creator", same(intent.creator, want.hubWallet) && same(relayData.address, intent.creator)],
    ["relay payload", payload !== undefined && same(relayData.payload, payload)],
  ];
  return checks.find(([, ok]) => !ok)?.[0];
}
