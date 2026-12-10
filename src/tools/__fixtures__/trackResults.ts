/** Every state a tracked swap or bridge, and a cancel, can answer with, for decisions to be tested on. */

import type { MmAction } from "../../services/moneyMarket/types.js";
import type { CancelResult } from "../../services/shared/intent/cancel.js";
import type { FollowState, NeedsSupport } from "../../services/shared/states.js";
import { trackDecision as bridgeTrackDecision } from "../decisions/bridge.js";
import { trackDecision as mmTrackDecision } from "../decisions/moneyMarket.js";
import { trackDecision } from "../decisions/swap.js";

export const TX = `0x${"a".repeat(64)}`;
export const CANCEL_TX = `0x${"c".repeat(64)}`;
export const HUB_TX = `0x${"1".repeat(64)}`;
export const ID = "11111111-1111-4111-8111-111111111111";
export const ARBITRUM = { key: "0xa4b1.arbitrum", name: "Arbitrum" };
export const BASE = { key: "0x2105.base", name: "Base" };
const MINIMUM = { amount: "9.9", symbol: "USDC", chainName: "Base" };

// Every reason, so a new one can't be left out of what decisions are tested on.
const SUPPORT = Object.keys({
  failed: true,
  abandoned: true,
  submit_refused: true,
  submitted_differently: true,
  multiple_messages: true,
  held_on_hub: true,
  stalled: true,
  cancel_unconfirmed: true,
  hub_refused: true,
} satisfies Record<NeedsSupport, true>) as NeedsSupport[];
export const STATES: FollowState[] = [
  { status: "not_found" },
  { status: "pending", reason: "not_mined", retryAfterSec: 15 },
  { status: "pending", reason: "submitted", retryAfterSec: 15 },
  { status: "pending", reason: "queued", retryAfterSec: 15 },
  { status: "in_progress", stage: "relaying", retryAfterSec: 15 },
  { status: "in_progress", stage: "cancelling", retryAfterSec: 15 },
  { status: "delivered", arrival: "confirmed", dstTxHash: "0xdd" },
  { status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX, retryAfterSec: 15 },
  { status: "delivered", arrival: "final_hop", hubTxHash: HUB_TX },
  { status: "failed", funds: "returned" },
  { status: "failed", funds: "returning" },
  { status: "failed", funds: "cancel_to_recover" },
  ...SUPPORT.flatMap(reason => [true, false].map(alerted => ({ status: "needs_support" as const, reason, alerted }))),
];

export const trackedSwap = (state: FollowState) =>
  trackDecision({ txHash: TX, quoteId: ID, chain: ARBITRUM, toChain: BASE, minimumReceived: MINIMUM, ...state });
export const trackedBridge = (state: FollowState) =>
  bridgeTrackDecision({ txHash: TX, bridgeId: ID, chain: ARBITRUM, toChain: BASE, ...state });
export const MM_ACTIONS: MmAction[] = ["supply", "repay", "borrow", "withdraw"];
/**
 * The states a money market action can answer with. It is no intent: nothing is cancelled, and nothing it sent comes
 * back by itself, so a cancel on its way or unconfirmed and a `failed` with its funds never occur.
 */
export const MM_STATES: FollowState[] = STATES.filter(
  state =>
    state.status !== "failed" &&
    !(state.status === "in_progress" && state.stage === "cancelling") &&
    !(state.status === "needs_support" && state.reason === "cancel_unconfirmed"),
);
/** A payout names where it goes only when that is another chain. */
export const trackedMoneyMarket = (action: MmAction, state: FollowState, toChain?: typeof BASE) =>
  mmTrackDecision({ txHash: TX, actionId: ID, action, chain: ARBITRUM, ...(toChain && { toChain }), ...state });

const base = { txHash: TX, quoteId: ID, chain: ARBITRUM };
export const CANCEL_RESULTS: CancelResult[] = [
  { txHash: TX, quoteId: ID, status: "not_found" },
  { txHash: TX, quoteId: ID, status: "not_found", cancelTxHash: CANCEL_TX },
  ...(["not_submitted", "solved", "cancelled", "refunding", "not_on_hub_yet", "too_late"] as const).map(reason => ({
    ...base,
    status: "not_cancellable" as const,
    reason,
  })),
  {
    ...base,
    status: "ready",
    steps: [
      { kind: "cancel", chainId: 42161, tx: { from: "0x1", to: "0x2", value: "0x0", data: "0x", chainId: "0xa4b1" } },
    ],
  },
  { ...base, status: "cancelling", cancelTxHash: CANCEL_TX, retryAfterSec: 15 },
  { ...base, status: "cancelled", cancelTxHash: CANCEL_TX },
  { ...base, status: "cancel_unconfirmed", cancelTxHash: CANCEL_TX },
];
