/**
 * What the swap and bridge flows and the source adapters share. Types only, besides one constant, so
 * the SDK wrapper, the adapters and the flow load without each other.
 */

import type { ChainInfo } from "../../sodaxApi.js";
import type { Approval, BuiltIntent, Intent, IntentRequest } from "../../swap/swapsApi.js";
import type { EvmTx } from "../evmTx.js";

/**
 * The non-EVM families a swap can start from. Not Bitcoin (its swaps go through a Bound trading wallet), Stacks
 * (the SDK can't build its cancel) or ICON (being retired).
 */
export const NON_EVM_SOURCE_TYPES = ["NEAR", "STELLAR", "SUI", "SOLANA", "INJECTIVE"] as const;
export type NonEvmSourceType = (typeof NON_EVM_SOURCE_TYPES)[number];
export type SourceFamily = "EVM" | NonEvmSourceType;

interface SourceBase {
  adapter: SourceAdapter;
  /** What the swap tx calls: a spoke's asset manager, or the hub's intents contract, as the SDK config spells it. */
  swapContract: string;
  /** An EVM chain's id, for the steps its wallet sends. */
  chainId?: number;
}

/** The hub: its swap tx creates the intent itself, so nothing is relayed and an unsubmitted intent is refunded. */
export interface HubSource extends SourceBase {
  kind: "hub";
}

/** A spoke: its `connection` carries a deposit or a cancel to the hub. */
export interface SpokeSource extends SourceBase {
  kind: "spoke";
  /** As the SDK config spells it. */
  connection: string;
}

/** A chain a swap can start from, pinned from the SDK config. */
export type SourceChain = HubSource | SpokeSource;

/** A source with the chain it's on. */
export type Source = SourceChain & { chain: ChainInfo };

/** `value` and `chainId` are hex quantities. */
export type StepTx = EvmTx & { chainId: string };

/** What an approve step lets the spender take, as its calldata sets it. */
export interface Allowance {
  /** The token contract the tx calls. */
  token: string;
  symbol: string;
  spender: string;
  /** In token units, like the quote's amounts: 0 on a reset. */
  amount: string;
}

/** A step an EVM wallet sends. */
export interface EvmStep {
  kind: "reset_approve" | "approve" | "swap" | "bridge";
  chainId: number;
  tx: StepTx;
  /** On an approve or a reset. */
  approves?: Allowance;
}

/** A non-EVM step: the SDK's unsigned raw tx for the family's wallets, as JSON (`jsonSafe`). */
export interface NonEvmStep {
  kind: "swap" | "cancel" | "bridge";
  chainKey: string;
  chainType: NonEvmSourceType;
  tx: unknown;
}

export type Step = EvmStep | NonEvmStep;

/** What the user's wallet sends to cancel: an EVM tx, or a non-EVM spoke's raw tx. */
export type CancelStep = { kind: "cancel"; chainId: number; tx: StepTx } | NonEvmStep;

/**
 * EIP-5792 `wallet_sendCalls`, for wallets that batch: it replaces the steps it lists. Its `calls` are
 * those steps' `{to, value, data}` in order, left to the agent so the calldata isn't returned twice.
 */
export interface Batch {
  replaces: EvmStep["kind"][];
  method: "wallet_sendCalls";
  params: [{ version: "2.0.0"; chainId: string; from: string; atomicRequired: true }];
}

/** The Swaps API's cancel for a spoke's intent, which the swap module passes in: shared code calls none of it. */
export type BuildCancel = (srcChainKey: string, intent: Intent) => Promise<EvmTx>;

/** A swap whose intent the quote checked, for its source to build the steps of. */
export interface SwapToBuild {
  request: IntentRequest;
  built: BuiltIntent;
  /** The token's allowance (or trustline room) already covers the amount. */
  approved: boolean;
  symbol: string;
  decimals: number;
  /** The Swaps API's approval for the amount, which the swap module passes in: shared code calls none of it. */
  buildApprove(request: IntentRequest): Promise<Approval>;
}

/**
 * What differs by source chain, as plain functions: each source names one (`pinnedSourceOf`), so quote, track and
 * cancel never ask which family a chain is.
 */
export interface SourceAdapter {
  /** The family of the wallets that send its steps. */
  family: SourceFamily;
  /** How its chain spells a tx hash, as the backend keys a swap on the exact string; `format` names the shape. */
  txHash: { format: string; spell(text: string): string | undefined };
  /** Its messages carry a payload's keccak only (Solana), so the relay takes the payload with the tx. */
  commitsHash: boolean;
  /** A read a ready quote makes first where building the swap doesn't read the chain, so a dead RPC fails then. */
  probe?(chainKey: string): Promise<unknown>;
  /** Refuses a sender whose swaps or bridges nothing here is known to follow. */
  checkSender?(address: string): void;
  /** The steps the user's wallet sends for the checked intent, checked as far as the family allows. */
  prepareSwap(source: Source, swap: SwapToBuild): Promise<{ steps: Step[]; batch?: Batch }>;
  /** The cancel step for the hub's intent, checked before anyone signs it. */
  cancelStep(source: Source, intent: Intent, buildCancel: BuildCancel): Promise<CancelStep>;
  /**
   * A non-EVM family's bridge deposit as its wallet signs it, from the raw tx the SDK built: checked as a swap's
   * (`callsPinned`, against `expected`, the Bridge API's own build's target), then readied (`finish`).
   */
  depositStep?(source: Source, raw: unknown, expected?: unknown): NonEvmStep;
}
