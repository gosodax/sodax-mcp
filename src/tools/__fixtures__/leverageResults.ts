/** Leverage tool results as the services return them, for decisions to be tested on. */

import type { Positions } from "../../services/leverage/position.js";
import type { LeverageQuote } from "../../services/leverage/prepare.js";
import type { VaultFacts } from "../../services/leverage/vaults.js";
import type { CancelResult } from "../../services/shared/intent/cancel.js";
import type { FollowState } from "../../services/shared/states.js";
import { trackDecision } from "../decisions/leverage.js";
import { ARBITRUM, BASE, CANCEL_RESULTS, ID, TX } from "./trackResults.js";

const SONIC = { key: "sonic", name: "Sonic" };
const LATER = "2026-10-26T12:20:00.000Z";
const VAULT = { name: "lsodaWEETH", address: "0xvault", asset: "weETH", netAprPercent: 4.2, totalAssetsUsd: "2500.00" };
const WALLET = `0x${"1".repeat(40)}`;
const HUB_WALLET = `0x${"c".repeat(40)}`;

const DEPOSIT = {
  operation: "deposit",
  vault: VAULT,
  from: { chain: ARBITRUM, symbol: "USDC", address: "0xusdc", amount: "5" },
  to: { chain: SONIC, symbol: "lsodaWEETH", address: "0xvault", expectedAmount: "0.0012" },
  usdValue: "5.00",
  usdOut: "4.98",
  quotedAt: LATER,
} as const;

const WITHDRAW = {
  operation: "withdraw",
  vault: VAULT,
  from: { chain: ARBITRUM, symbol: "lsodaWEETH", address: "0xvault", amount: "0.0012" },
  to: { chain: BASE, symbol: "USDC", address: "0xusdc", expectedAmount: "4.9" },
  usdValue: "4.98",
  usdOut: "4.90",
  quotedAt: LATER,
} as const;

const ready = {
  status: "ready",
  slippageBps: 100,
  quoteId: ID,
  intentHash: "0xintent",
  expiresAt: LATER,
  expiresInSec: 1200,
  fromAddress: WALLET,
  checks: { balance: "not_checked", recipient: "ok" },
} as const;

export const LEVERAGE_PRICES = {
  deposit: { ...DEPOSIT, status: "price", prepareNeeds: ["fromAddress"] },
  "deposit, negative yield": {
    ...DEPOSIT,
    vault: { ...VAULT, netAprPercent: -1.5 },
    status: "price",
    prepareNeeds: [],
    fromAddress: WALLET,
  },
  withdraw: { ...WITHDRAW, status: "price", prepareNeeds: ["toAddress"], fromAddress: WALLET },
} satisfies Record<string, LeverageQuote>;

export const LEVERAGE_READY = {
  deposit: {
    ...DEPOSIT,
    ...ready,
    to: { ...DEPOSIT.to, minimumAmount: "0.0011" },
    toAddress: HUB_WALLET,
    partnerFee: { bps: 10, amount: "0.005", symbol: "USDC" },
    steps: [
      {
        kind: "approve",
        chainId: 42161,
        tx: { from: WALLET, to: "0xusdc", value: "0x0", data: "0x", chainId: "0xa4b1" },
        approves: { token: "0xusdc", spender: "0xspender", amount: "5", symbol: "USDC" },
      },
      {
        kind: "deposit",
        chainId: 42161,
        tx: { from: WALLET, to: "0xam", value: "0x0", data: "0x", chainId: "0xa4b1" },
      },
    ],
  },
  withdraw: {
    ...WITHDRAW,
    ...ready,
    to: { ...WITHDRAW.to, minimumAmount: "4.85" },
    toAddress: WALLET,
    steps: [
      {
        kind: "withdraw",
        chainId: 42161,
        tx: { from: WALLET, to: "0xconn", value: "0x0", data: "0x", chainId: "0xa4b1" },
      },
    ],
  },
} satisfies Record<string, LeverageQuote>;

export const VAULT_FACTS: VaultFacts[] = [
  {
    name: "lsodaWEETH",
    address: "0xvault",
    asset: { address: "0xweeth", symbol: "weETH", decimals: 18 },
    netAprPercent: 4.2,
    aprParts: {
      supplyPercent: 3,
      borrowPercent: 2.5,
      stakingPercent: 3,
      stakingSource: "ether.fi",
      stakingStale: false,
    },
    exposure: 4,
    targetLtvPercent: 66.7,
    totalAssets: { amount: "120", usd: "400000.00" },
  } as unknown as VaultFacts,
];

const ROW = {
  chain: ARBITRUM,
  vault: "lsodaWEETH",
  shares: "0.0012",
  asset: { amount: "0.0013", symbol: "weETH" },
  usd: "4.98",
};

export const POSITIONS: Record<string, Positions> = {
  "one chain, none": { address: WALLET, chainsRead: [ARBITRUM], rows: [] },
  "every chain, none": { address: WALLET, chainsRead: [ARBITRUM, BASE], rows: [] },
  "every chain, some": { address: WALLET, chainsRead: [ARBITRUM, BASE], rows: [ROW] },
} as unknown as Record<string, Positions>;

const tracked = { txHash: TX, quoteId: ID, chain: ARBITRUM, toChain: SONIC, minimumReceived: undefined };

export const trackedDeposit = (state: FollowState) =>
  trackDecision({ ...tracked, operation: "deposit", ...state } as Parameters<typeof trackDecision>[0]);

/** A withdrawal from EVM, whose cancel isn't served yet (`leverage/families.ts`). */
export const trackedWithdraw = (state: FollowState) =>
  trackDecision({
    ...tracked,
    toChain: BASE,
    operation: "withdraw",
    cancellable: false,
    ...state,
  } as Parameters<typeof trackDecision>[0]);

/** A delivered deposit, with the shares read once on delivery. */
export const deliveredDeposit = () =>
  trackDecision({
    ...tracked,
    operation: "deposit",
    status: "delivered",
    arrival: "confirmed",
    dstTxHash: "0xdd",
    held: ROW,
  } as Parameters<typeof trackDecision>[0]);

/** Every cancel answer for a deposit and for a withdraw, and the withdraw's own: its cancel isn't served yet. */
export const LEVERAGE_CANCELS: CancelResult[] = [
  ...(["deposit", "withdraw"] as const).flatMap(operation => CANCEL_RESULTS.map(result => ({ ...result, operation }))),
  { txHash: TX, quoteId: ID, chain: ARBITRUM, status: "not_cancellable", reason: "not_served", operation: "withdraw" },
];
