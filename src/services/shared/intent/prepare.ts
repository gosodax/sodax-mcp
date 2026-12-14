/**
 * What a swap and a vault deposit or withdraw do alike before the wallet signs: the price (the quote, its minimum,
 * the deadline and the market check), and the record that track and cancel follow. Each product works out its own
 * sides, build and steps between the two.
 */

import type { PartnerFee } from "../../partnerFee.js";
import { intentHash, userHubWallet } from "../../sodax.js";
import type { ChainInfo } from "../../sodaxApi.js";
import { chainRead, logRelayData } from "../chain.js";
import type { RecipientCheck } from "../destination.js";
import { ActionError, NOUN } from "../errors.js";
import { swapMismatch } from "../sources/evm.js";
import type { Batch, Source, Step } from "../sources/types.js";
import type { CatalogToken } from "../tokens.js";
import { formatUnits } from "../units.js";
import { usdValue } from "../usd.js";
import { getDeadline, leavesTimeToSend } from "./api.js";
import type { IntentFlow } from "./flow.js";
import {
  DEFAULT_DEADLINE_MINUTES,
  DEFAULT_SLIPPAGE_BPS,
  checkMarket,
  minimumOf,
  suggestAmount,
  tooShort,
  zeroOutput,
} from "./pricing.js";
import type { IntentRecord } from "./records.js";
import { INTENT_KEEP_MS } from "./state.js";
import type { BuiltIntent } from "./types.js";
import { type ExpectedIntent, findIntentMismatch } from "./verify.js";

/** One side of an intent: a token on a chain, by the hub asset it prices as. */
export interface Leg {
  chain: ChainInfo;
  symbol: string;
  address: string;
  decimals: number;
  hubAsset: string;
}

/** A catalog token's side. */
export const legOf = ({ chain, token }: { chain: ChainInfo; token: CatalogToken }): Leg => ({
  chain,
  symbol: token.symbol,
  address: token.address,
  decimals: token.decimals,
  hubAsset: token.hubAsset,
});

type Side = Pick<Leg, "chain" | "symbol" | "address">;

export interface IntentSummary {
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

export interface Priced {
  summary: IntentSummary;
  quoted: bigint;
  /** The intent's floor, a prepared quote's alone: a price holds nothing to one. */
  minOutput: bigint;
  slippageBps: number;
  /** A prepare's alone. */
  deadline?: string;
  /** The partner fee taken from the amount sent, in its base units. */
  fee: bigint;
  usd: number | null;
}

export interface PriceArgs {
  from: Leg;
  to: Leg;
  amount: bigint;
  partnerFee?: PartnerFee;
  quote(): Promise<{ amount: bigint; quotedAt: string }>;
  /** A prepare's: the source its wallet signs on, and the deadline asked for. */
  prepare?: { source: Source; deadlineMinutes?: number };
  slippageBps?: number;
  /** What the user does with the amount, in a suggestion of another: swap, deposit, withdraw. */
  verb?: string;
  /** What the sender holds of what it sends, when read: a smaller amount suggested never exceeds it. */
  held?: bigint;
  /** Arguments a suggested amount's pick sets with it, where the call counts its amount in another unit. */
  pickArgs?: Record<string, string>;
}

/**
 * The quote and what decides on it. `quote` refuses as its product words it; too small an amount is then offered one
 * worth quoting. A prepare also reads its deadline and, where building doesn't read the chain the wallet signs on,
 * probes it: a dead RPC fails the quote before any steps, not the track after the user has sent them.
 */
export async function priceIntent(flow: IntentFlow, args: PriceArgs): Promise<Priced> {
  const { from, to, amount, partnerFee, prepare, verb } = args;
  const suggest = { verb, held: args.held, pickArgs: args.pickArgs };
  const usdSent = usdValue(from.hubAsset, formatUnits(amount, from.decimals));
  const source = prepare?.source;
  const probe = source?.adapter.probe;
  const [{ amount: quoted, quotedAt }, deadline, usd] = await Promise.all([
    args.quote().catch(async (error: unknown) => {
      throw error instanceof ActionError && error.code === "AMOUNT_TOO_LOW"
        ? suggestAmount(error, from, amount, await usdSent, suggest)
        : error;
    }),
    prepare
      ? getDeadline(flow.base, (prepare.deadlineMinutes ?? DEFAULT_DEADLINE_MINUTES) * 60, flow.product).catch(
          error => {
            throw tooShort(error, prepare.deadlineMinutes);
          },
        )
      : undefined,
    usdSent,
    source && probe ? chainRead(source.chain, () => probe(source.chain.key)) : undefined,
  ]);
  const slippageBps = args.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const minOutput = minimumOf(quoted, slippageBps);
  if ((prepare ? minOutput : quoted) === 0n) {
    throw suggestAmount(zeroOutput(!!prepare), from, amount, usd, suggest);
  }
  const fee = partnerFee ? (amount * BigInt(partnerFee.bps)) / 10_000n : 0n;
  // The solver's amount passes through the API unchecked. The oracle was just read, so no added wait.
  const usdOut = await usdValue(to.hubAsset, formatUnits(quoted, to.decimals));
  checkMarket(
    { usdIn: usd, usdOut, feeBps: partnerFee?.bps },
    {
      "chain.key": from.chain.key,
      "dst_chain.key": to.chain.key,
      "token.address": from.address,
      "dst_token.address": to.address,
    },
    verb,
  );
  const side = ({ chain, symbol, address }: Leg): Side => ({ chain, symbol, address });
  const summary: IntentSummary = {
    from: { ...side(from), amount: formatUnits(amount, from.decimals) },
    to: { ...side(to), expectedAmount: formatUnits(quoted, to.decimals) },
    usdValue: usd?.toFixed(2) ?? null,
    usdOut: usdOut?.toFixed(2) ?? null,
    quotedAt,
    ...(partnerFee && {
      partnerFee: { bps: partnerFee.bps, amount: formatUnits(fee, from.decimals), symbol: from.symbol },
    }),
  };
  return { summary, quoted, minOutput, slippageBps, deadline, fee, usd };
}

/** What a ready quote adds to its summary, once its intent is checked and kept. */
export interface ReadyFields {
  status: "ready";
  /** The least the intent lets a solver deliver: the expected amount less the slippage. */
  to: IntentSummary["to"] & { minimumAmount: string };
  slippageBps: number;
  quoteId: string;
  /** The hub's id of the intent, for `GET /intent/:intentHash` and the logs. */
  intentHash: string;
  /** ISO time; the step must be mined, and tracked, before it. */
  expiresAt: string;
  /** Seconds from now to `expiresAt`, for agents that can't do time arithmetic. */
  expiresInSec: number;
  fromAddress: string;
  toAddress: string;
  checks: { balance: "not_checked"; recipient: RecipientCheck };
  steps: Step[];
  batch?: Batch;
}

/** A ready quote: its product's summary, and what preparing it kept and built. */
export type ReadyIntent<S extends IntentSummary = IntentSummary> = S & ReadyFields;

/**
 * The checked intent, kept past its deadline so one sent near it is still followed to its fill, its refund or its
 * cancel, and the ready quote's fields. The builds before it can take most of a minute, which a short deadline can't
 * spare.
 */
export async function keepIntent(
  flow: IntentFlow,
  { summary, minOutput, slippageBps }: Priced,
  args: {
    deadline: string;
    deadlineMinutes?: number;
    source: Source;
    to: Leg;
    fromAddress: string;
    toAddress: string;
    recipient: RecipientCheck;
    built: BuiltIntent;
    prepared: { steps: Step[]; batch?: Batch };
    /** A vault deposit's or withdraw's, which track and cancel read. */
    mark?: Pick<IntentRecord, "operation" | "vault">;
  },
): Promise<ReadyFields> {
  const { deadline, source, to, fromAddress, built } = args;
  if (!leavesTimeToSend(deadline)) {
    throw tooShort(
      new ActionError("DEADLINE_TOO_SHORT", `Preparing the ${NOUN[flow.product]} left too little time to send it.`),
      args.deadlineMinutes,
    );
  }
  const minimumAmount = formatUnits(minOutput, to.decimals);
  const { id: quoteId } = await flow.records.put(
    {
      srcChainKey: source.chain.key,
      dstChainKey: to.chain.key,
      srcAddress: fromAddress,
      ...args.mark,
      intent: built.intent,
      relayData: built.relayData,
      minimumReceived: { amount: minimumAmount, symbol: to.symbol, chainName: to.chain.name },
    },
    Number(deadline) * 1000 + INTENT_KEEP_MS,
  );
  logRelayData(source, { "chain.key": source.chain.key, "quote.id": quoteId }, built.relayData);
  return {
    status: "ready",
    to: { ...summary.to, minimumAmount },
    slippageBps,
    quoteId,
    intentHash: intentHash(built.intent),
    expiresAt: new Date(Number(deadline) * 1000).toISOString(),
    expiresInSec: Math.max(0, Math.floor(Number(deadline) - Date.now() / 1000)),
    fromAddress,
    toAddress: args.toAddress,
    checks: { balance: "not_checked", recipient: args.recipient },
    ...args.prepared,
  };
}

/** The user's hub wallet on the SODAX hub for an address on a chain: an intent's creator, and where it sends. */
export const hubWalletOf = (chainKey: string, address: string) =>
  userHubWallet(chainKey, address).catch(() => {
    throw new ActionError("UPSTREAM_UNAVAILABLE", "Couldn't look up the user's SODAX hub wallet.");
  });

/** A built intent other than the one quoted: possibly a compromised or broken upstream. */
export function checkIntent(want: ExpectedIntent, built: BuiltIntent): void {
  const mismatch = findIntentMismatch(want, built);
  if (mismatch) throw swapMismatch(want, mismatch, built.tx);
}
