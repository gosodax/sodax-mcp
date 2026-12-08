/**
 * `sodax_bridge_prepare`: a bridge checked end to end before anything is built (pair, addresses, recipient, limit),
 * built by the Bridge API and checked against the SDK's own build, then kept for submit and track. A bridge moves one
 * asset 1:1 through its hub vault, so there's no price to quote: what's received is the amount sent, less any partner
 * fee, in the received token's decimals.
 */

import { sameHex as same } from "../../constants.js";
import type { PartnerFee } from "../partnerFee.js";
import { type Holding, readBalances } from "../shared/balance.js";
import { logRelayData, sourceChainFor } from "../shared/chain.js";
import { checkRecipient } from "../shared/destination.js";
import { ActionError } from "../shared/errors.js";
import { ask } from "../shared/recovery.js";
import { checkAddress } from "../shared/resolver.js";
import { type AddressField, EVM_BURN_ADDRESS, addressesNeeded, resolveSide } from "../shared/sides.js";
import type { Batch, Step } from "../shared/sources/types.js";
import { type CatalogToken, nativeToken } from "../shared/tokens.js";
import { formatUnits, parseUnits } from "../shared/units.js";
import { bridgeAmounts } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import type { BridgeRequest } from "./bridgeApi.js";
import { buildEvmBridge, buildNonEvmBridge } from "./build.js";
import { getBridgeCatalog } from "./catalog.js";
import { chainToken, checkBridgeLimit, checkBridgePair } from "./pair.js";
import { BRIDGE_KEEP_MS, SIGN_WINDOW_MS, bridgeRecords } from "./records.js";

/** A bridge as a preview takes it: what is sent and received, no addresses. */
export interface BridgePairInput {
  fromChain: string;
  fromToken: string;
  toChain: string;
  toToken: string;
  /** In token units, as the user gives it. */
  amount: string;
}

export interface BridgeInput extends BridgePairInput {
  fromAddress?: string;
  toAddress?: string;
}

/**
 * What the user pays besides any partner fee: the bridge charges nothing of its own, and the source chain's gas is
 * the wallet's to set, in that chain's native token. Never estimated here.
 */
export interface NetworkFee {
  paidIn?: string;
  estimated: false;
}

interface Side {
  chain: ChainInfo;
  symbol: string;
  address: string;
  /** In token units. */
  amount: string;
}

/** What a bridge's confirm summary warns of: the wallet's balance read before signing, and a token that changes. */
export const BRIDGE_WARNINGS = ["balance_short", "no_gas", "balance_unchecked", "different_token"] as const;
export type BridgeWarning = (typeof BRIDGE_WARNINGS)[number];

/** The connection's fee, in the token sent: "0" when it charges none. */
export interface PartnerFeeAmount {
  amount: string;
  symbol: string;
}

/** What the bridge step goes through, from the build checked against the SDK's own: for the user to see before signing. */
interface BridgeStepSummary {
  /** The user's SODAX hub wallet on Sonic, which the deposit passes through. */
  hubWallet: string;
  checkedAgainst: "sdk";
}

export interface BridgeQuote {
  status: "ready";
  bridgeId: string;
  /** ISO time: send the steps before it. Not an on-chain deadline: a later send lands unchecked, so prepare again. */
  expiresAt: string;
  expiresInSec: number;
  from: Side;
  /** What the recipient gets. */
  to: Side;
  partnerFee: PartnerFeeAmount;
  networkFee: NetworkFee;
  fromAddress: string;
  toAddress: string;
  /** The sender's balances on the source chain, in token units, when they could be read. */
  balance?: { token: string; native: string };
  warnings: BridgeWarning[];
  steps: (Step & { bridges?: BridgeStepSummary })[];
  /** From an EVM spoke with an approve: the approve and the bridge as one EIP-5792 batch, for a wallet that batches. */
  batch?: Batch;
}

/** What a bridge would do, building and holding nothing: for showing it before the user is ready to sign. */
export interface BridgePreview {
  status: "preview";
  from: Side;
  /** What the recipient would get. */
  to: Side;
  partnerFee: PartnerFeeAmount;
  networkFee: NetworkFee;
  /** The most this route takes now, in the token sent. */
  maxAmount: string;
  /** What sodax_bridge_prepare needs besides these arguments. */
  prepareNeeds: ("fromAddress" | "toAddress")[];
}

/** What a preview and a prepare check first, reading no chain: the sides, the source, the pair and the amounts. */
function checkedPair(input: BridgePairInput, partnerFee?: PartnerFee) {
  const catalog = getBridgeCatalog();
  const from = resolveSide(catalog, input.fromChain, input.fromToken, "from");
  const to = resolveSide(catalog, input.toChain, input.toToken, "to");
  // Only a chain track can follow the deposit from: nothing else would submit it.
  const source = { ...sourceChainFor(catalog, from.chain), chain: from.chain };
  checkBridgePair(catalog, from, to);
  const amount = parseUnits(input.amount, from.token.decimals);
  const { delivered, feeInSource } = bridgeAmounts(amount, chainToken(from), chainToken(to), partnerFee);
  if (delivered === 0n) {
    throw new ActionError("AMOUNT_TOO_LOW", "The amount is too small: the recipient would get nothing.", {
      details: { field: "amount" },
      recovery: ask("amount"),
    });
  }
  // The wallet pays the source chain's gas, in its native token; nothing here estimates it.
  const native = nativeToken(catalog, from.chain.key);
  return {
    from,
    to,
    source,
    amount,
    delivered,
    // An EVM sender's address is theirs on an EVM destination too; any other pair needs the recipient given.
    defaultsToSender: from.config.type === "EVM" && to.config.type === "EVM",
    networkFee: { ...(native && { paidIn: native.symbol }), estimated: false as const },
    fee: { amount: formatUnits(feeInSource, from.token.decimals), symbol: from.token.symbol },
  };
}

export async function previewBridge(input: BridgePairInput, partnerFee?: PartnerFee): Promise<BridgePreview> {
  const { from, to, amount, delivered, defaultsToSender, fee, networkFee } = checkedPair(input, partnerFee);
  const maxAmount = await checkBridgeLimit(amount, from, to);
  return {
    status: "preview",
    from: describe(from, amount),
    to: describe(to, delivered),
    partnerFee: fee,
    networkFee,
    maxAmount,
    prepareNeeds: defaultsToSender ? ["fromAddress"] : ["fromAddress", "toAddress"],
  };
}

export async function prepareBridge(input: BridgeInput, partnerFee?: PartnerFee): Promise<BridgeQuote> {
  const { from, to, source, amount, delivered, defaultsToSender, fee, networkFee } = checkedPair(input, partnerFee);
  const fromAddress = input.fromAddress
    ? checkAddress(input.fromAddress, from.chain, "fromAddress", "bridge")
    : undefined;
  if (fromAddress) source.adapter.checkSender?.(fromAddress);
  const toAddress = input.toAddress
    ? checkAddress(input.toAddress, to.chain, "toAddress", "bridge")
    : defaultsToSender
      ? fromAddress
      : undefined;
  // The recipient the bridge ends with, the sender's own address included: a placeholder sender pays the burn address.
  if (toAddress && to.config.type === "EVM" && same(toAddress, EVM_BURN_ADDRESS)) {
    const field = input.toAddress ? "toAddress" : "fromAddress";
    throw new ActionError("INVALID_ADDRESS", `That address burns whatever it receives on ${to.chain.name}.`, {
      details: { field },
      recovery: ask(field),
    });
  }
  // A recipient that defaults to the sender isn't asked for: it comes with fromAddress.
  const missing: AddressField[] = [];
  if (!fromAddress) missing.push("fromAddress");
  if (!toAddress && !defaultsToSender) missing.push("toAddress");
  if (!fromAddress || !toAddress) throw addressesNeeded(missing, from.chain, to.chain, "bridge");
  // Before any upstream call, so a prepare refused for a full store costs nothing.
  await bridgeRecords.checkRoom();

  // Read alongside the checks and the build: a balance that can't be read is a warning, never a refusal.
  const reading = readBalances(
    { chain: from.chain.key, address: fromAddress, token: from.token.address },
    getBridgeCatalog(),
  ).catch(() => undefined);
  await Promise.all([
    checkBridgeLimit(amount, from, to),
    checkRecipient({
      product: "bridge",
      chainKey: to.chain.key,
      chainType: to.config.type,
      chainName: to.chain.name,
      token: to.token,
      address: toAddress,
      amount: delivered,
    }),
  ]);

  const request: BridgeRequest = {
    srcChainKey: from.chain.key,
    srcAddress: fromAddress,
    srcToken: from.token.address,
    amount,
    dstChainKey: to.chain.key,
    dstToken: to.token.address,
    recipient: toAddress,
    partnerFee,
  };
  const built =
    source.adapter.family === "EVM"
      ? await buildEvmBridge(request, source, from.token)
      : await buildNonEvmBridge(request, source, from.token.symbol);
  // What the agent is told to send by; the build itself is kept for as long as a bridge sent late is followed.
  const prepared = Date.now();
  const sendBy = prepared + SIGN_WINDOW_MS;
  const kept = await bridgeRecords.put(
    {
      srcChainKey: from.chain.key,
      dstChainKey: to.chain.key,
      srcAddress: fromAddress,
      relayData: built.relayData,
      ...(source.kind === "hub" && "deposit" in built && { depositCalldata: built.deposit.data }),
    },
    prepared + BRIDGE_KEEP_MS,
  );
  logRelayData(source, { "chain.key": from.chain.key, "bridge.id": kept.id }, built.relayData);
  const read = await reading;
  // The token sent, or the native coin when that's the one.
  const balance = read && { token: read.token ?? read.native, native: read.native };
  return {
    status: "ready",
    bridgeId: kept.id,
    expiresAt: new Date(sendBy).toISOString(),
    expiresInSec: Math.round((sendBy - Date.now()) / 1000),
    from: describe(from, amount),
    to: describe(to, delivered),
    partnerFee: fee,
    networkFee,
    fromAddress,
    toAddress,
    ...(balance && { balance: { token: balance.token.amount, native: balance.native.amount } }),
    warnings: bridgeWarnings(balance, from.token, to.token, amount),
    steps: built.steps.map(step =>
      step.kind === "bridge"
        ? { ...step, bridges: { hubWallet: built.relayData.address, checkedAgainst: "sdk" as const } }
        : step,
    ),
    ...("batch" in built && built.batch && { batch: built.batch }),
  };
}

/** What the user should hear before signing: a balance short of the amount or of gas, or a token that changes. */
function bridgeWarnings(
  balance: { token: Holding; native: Holding } | undefined,
  sent: CatalogToken,
  received: CatalogToken,
  amount: bigint,
): BridgeWarning[] {
  const warnings: BridgeWarning[] = [];
  if (!balance) {
    warnings.push("balance_unchecked");
  } else {
    if (BigInt(balance.token.baseUnits) < amount) warnings.push("balance_short");
    // Gas is never estimated here, so only an empty native balance is certain to be short.
    if (!sent.isNative && BigInt(balance.native.baseUnits) === 0n) warnings.push("no_gas");
  }
  if (sent.symbol !== received.symbol) warnings.push("different_token");
  return warnings;
}

function describe({ chain, token }: { chain: ChainInfo; token: CatalogToken }, baseUnits: bigint): Side {
  return { chain, symbol: token.symbol, address: token.address, amount: formatUnits(baseUnits, token.decimals) };
}
