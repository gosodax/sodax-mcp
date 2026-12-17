/**
 * Quote a swap and, given the sender's address, build the transactions to sign.
 * Returns structure only; the tool words a quote's next step (an input error carries its own).
 *
 * Nothing here signs, holds funds or submits anything: the user's wallet sends
 * the steps, and the quote's record is what tracking later submits.
 */

import type { PartnerFee } from "../partnerFee.js";
import { checkPinnedConfig, isHubSource } from "../shared/chain.js";
import { checkRecipient } from "../shared/destination.js";
import { getSwapCatalog } from "../shared/intent/catalog.js";
import {
  type IntentSummary,
  type ReadyIntent,
  checkIntent,
  keepIntent,
  legOf,
  priceIntent,
} from "../shared/intent/prepare.js";
import type { IntentRequest } from "../shared/intent/types.js";
import { intentToken } from "../shared/intent/verify.js";
import {
  type AddressField,
  addressesNeeded,
  hubWalletOf,
  resolveAddresses,
  resolveSide,
  sourceFor,
} from "../shared/sides.js";
import { parseUnits } from "../shared/units.js";
import { SWAP } from "./flow.js";
import { buildApprove, buildIntent, checkAllowance, getQuote } from "./swapsApi.js";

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

export type SwapQuote =
  | (IntentSummary & {
      status: "price";
      /** What sodax_swap_prepare needs besides this call's arguments. */
      prepareNeeds: AddressField[];
    })
  | ReadyIntent;

export async function quoteSwap(input: QuoteInput, partnerFee?: PartnerFee): Promise<SwapQuote> {
  const catalog = await getSwapCatalog();
  const from = resolveSide(catalog, input.fromChain, input.fromToken, "from");
  const to = resolveSide(catalog, input.toChain, input.toToken, "to");
  // Only a chain track can follow the swap from: nothing else would submit it.
  const source = sourceFor(catalog, from);

  const amount = parseUnits(input.amount, from.token.decimals);
  const { fromAddress, toAddress, missing } = resolveAddresses(input, {
    from: from.chain,
    to,
    source,
    product: "swap",
  });
  if (input.mode === "prepare" && missing.length > 0) throw addressesNeeded(missing, from.chain, to.chain, "swap");
  // Only a prepare reserves room, so watching a price can't use up the key's open quotes.
  const ready = input.mode === "prepare" && fromAddress !== undefined && toAddress !== undefined;
  // Before any upstream call, so a prepare refused for a full store costs nothing.
  if (ready) await SWAP.records.checkRoom();

  const priced = await priceIntent(SWAP, {
    from: legOf(from),
    to: legOf(to),
    amount,
    partnerFee,
    quote: () =>
      getQuote({
        tokenSrc: from.token.address,
        tokenSrcChainKey: from.chain.key,
        tokenDst: to.token.address,
        tokenDstChainKey: to.chain.key,
        amount,
        partnerFee,
      }),
    ...(ready && { prepare: { source, deadlineMinutes: input.deadlineMinutes } }),
    slippageBps: input.slippageBps,
  });
  const { summary, deadline } = priced;
  if (!ready || deadline === undefined) return { status: "price", ...summary, prepareNeeds: missing };

  checkPinnedConfig(from.chain.key, from.config, source);

  const recipient = await checkRecipient({
    product: "swap",
    chainKey: to.chain.key,
    chainType: to.config.type,
    chainName: to.chain.name,
    token: to.token,
    address: toAddress,
    amount: priced.quoted,
  });
  const request: IntentRequest = {
    srcChainKey: from.chain.key,
    dstChainKey: to.chain.key,
    inputToken: from.token.address,
    outputToken: to.token.address,
    inputAmount: amount,
    minOutputAmount: priced.minOutput,
    deadline,
    srcAddress: fromAddress,
    dstAddress: toAddress,
    partnerFee,
  };
  // A native token needs no approval. The hub wallet is looked up to check the intent's creator.
  const [built, approved, hubWallet] = await Promise.all([
    buildIntent(request),
    from.token.isNative || checkAllowance(request),
    hubWalletOf(from.chain.key, fromAddress),
  ]);
  checkIntent(
    {
      inputAmount: amount - priced.fee,
      minOutputAmount: priced.minOutput,
      deadline,
      srcChainKey: from.chain.key,
      srcAddress: fromAddress,
      dstChainKey: to.chain.key,
      dstAddress: toAddress,
      inputToken: intentToken(from.chain.key, from.token),
      outputToken: intentToken(to.chain.key, to.token),
      ...(partnerFee && { partnerFee: { amount: priced.fee, address: partnerFee.address } }),
      hubWallet,
      createdBySigner: isHubSource(source),
    },
    built,
  );
  const prepared = await source.adapter.prepareSwap(source, {
    kind: "swap",
    request,
    built,
    approved,
    symbol: from.token.symbol,
    decimals: from.token.decimals,
    buildApprove: () => buildApprove(request),
  });
  const kept = await keepIntent(SWAP, priced, {
    deadline,
    deadlineMinutes: input.deadlineMinutes,
    source,
    to: legOf(to),
    fromAddress,
    toAddress,
    recipient,
    built,
    prepared,
  });
  return { ...summary, ...kept };
}
