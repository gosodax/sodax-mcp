/** Prepared money market actions as the service returns them, for decisions and tools to be tested on. Not built. */

import type { MmQuote } from "../../services/moneyMarket/types.js";
import { ARBITRUM, BASE } from "./trackResults.js";

export const ACTION_ID = "3e1a8620-798c-4dfa-8149-b803fad31f3a";
export const USER = `0x${"1".repeat(40)}`;
export const HUB_WALLET = `0x${"9".repeat(40)}`;
const ARB_USDC = `0x${"2".repeat(40)}`;
const BASE_USDC = `0x${"3".repeat(40)}`;
const ASSET_MANAGER = `0x${"4".repeat(40)}`;
const CONNECTION = `0x${"5".repeat(40)}`;
const EXPIRES_AT = "2099-01-01T00:05:00.000Z";

const tx = (to: string) => ({ from: USER, to, data: "0x1234", value: "0x0", chainId: "0xa4b1" });
const common = {
  status: "ready",
  actionId: ACTION_ID,
  expiresAt: EXPIRES_AT,
  expiresInSec: 300,
  chain: ARBITRUM,
  address: USER,
  hubWallet: HUB_WALLET,
  reserve: { vault: `0x${"6".repeat(40)}`, symbol: "sodaUSDC" },
} as const;
const onArbitrum = { chain: ARBITRUM, symbol: "USDC", address: ARB_USDC, amount: "5" };
// Owed by the position on Arbitrum: a borrow's debt names no token address (prepare.ts).
const owedOnArbitrum = { chain: ARBITRUM, symbol: "USDC", amount: "5" };

const SUPPLY: MmQuote = {
  ...common,
  action: "supply",
  send: onArbitrum,
  steps: [
    {
      kind: "approve",
      chainId: 42161,
      tx: tx(ARB_USDC),
      approves: { token: ARB_USDC, spender: ASSET_MANAGER, amount: "5", symbol: "USDC" },
    },
    { kind: "supply", chainId: 42161, tx: tx(ASSET_MANAGER) },
  ],
  batch: {
    replaces: ["approve", "supply"],
    method: "wallet_sendCalls",
    params: [{ version: "2.0.0", chainId: "0xa4b1", from: USER, atomicRequired: true }],
  },
};
const WITHDRAW: MmQuote = {
  ...common,
  action: "withdraw",
  receive: { chain: BASE, symbol: "USDC", address: BASE_USDC, amount: "5" },
  toAddress: USER,
  healthFactor: { before: 2, after: 1.951 },
  steps: [{ kind: "withdraw", chainId: 42161, tx: tx(CONNECTION) }],
};
const BORROW: MmQuote = {
  ...common,
  action: "borrow",
  receive: onArbitrum,
  debt: owedOnArbitrum,
  toAddress: USER,
  healthFactor: { before: null, after: 3.2 },
  steps: [{ kind: "borrow", chainId: 42161, tx: tx(CONNECTION) }],
};
const LOW = { before: 2, after: 1.499 };

/** One ready result per action, and the ones only some have: no approve, "max", a health factor under the warn line. */
export const MM_READY = {
  supply: SUPPLY,
  "supply, approved": { ...SUPPLY, steps: SUPPLY.steps.slice(1), batch: undefined },
  "supply, max": { ...SUPPLY, max: true },
  repay: {
    ...common,
    action: "repay",
    send: onArbitrum,
    healthFactor: { before: 2, after: 2.5 },
    steps: [{ kind: "repay", chainId: 42161, tx: tx(ASSET_MANAGER) }],
  },
  "repay, max": {
    ...common,
    action: "repay",
    send: onArbitrum,
    max: true,
    healthFactor: { before: 2, after: null },
    steps: [{ kind: "repay", chainId: 42161, tx: tx(ASSET_MANAGER) }],
  },
  "supply, another position": {
    ...SUPPLY,
    position: { chain: BASE, address: USER, hubWallet: `0x${"8".repeat(40)}` },
  },
  "repay, another position": {
    ...common,
    action: "repay",
    send: onArbitrum,
    position: { chain: BASE, address: `0x${"7".repeat(40)}`, hubWallet: `0x${"8".repeat(40)}` },
    healthFactor: { before: 1.2, after: 1.4 },
    steps: [{ kind: "repay", chainId: 42161, tx: tx(ASSET_MANAGER) }],
  },
  withdraw: WITHDRAW,
  "withdraw, max": { ...WITHDRAW, receive: onArbitrum, max: true, healthFactor: { before: null, after: null } },
  borrow: BORROW,
  "borrow, partner fee": {
    ...BORROW,
    receive: { ...onArbitrum, amount: "4.95" },
    debt: owedOnArbitrum,
    partnerFee: { amount: "0.05", address: `0x${"f".repeat(40)}` },
  },
} satisfies Record<string, MmQuote>;

/** A withdraw and a borrow that leave the health factor under the warn line. */
export const MM_LOW = {
  withdraw: {
    ...WITHDRAW,
    healthFactor: LOW,
    lowHealthFactor: true,
  },
  borrow: { ...BORROW, healthFactor: LOW, lowHealthFactor: true },
  "withdraw, max": {
    ...WITHDRAW,
    max: true,
    healthFactor: LOW,
    lowHealthFactor: true,
  },
} satisfies Record<string, MmQuote>;

const SOLANA = { key: "solana", name: "Solana" };
const SOLANA_USER = "7pDfGNrY3Be2yYW496rYzLQHVJzMDUyTWK2eguhZkPAx";
const onSolana = {
  chain: SOLANA,
  symbol: "USDC",
  address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  amount: "5",
};

const NEAR = { key: "near", name: "NEAR" };
const onNear = { chain: NEAR, symbol: "USDC", address: "usdc.near", amount: "5" };
const nearTx = (method: string, deposit?: string) => ({
  signerId: "alice.near",
  params: { contractId: "c.near", method, args: {}, ...(deposit && { deposit }) },
});

/**
 * Off EVM: one raw step for the family's wallet, a payout whose chain's rate limit can't be read, and a NEAR payout
 * whose recipient is registered first.
 */
export const MM_NON_EVM = {
  "supply from Solana": {
    ...common,
    chain: SOLANA,
    address: SOLANA_USER,
    action: "supply",
    send: onSolana,
    steps: [{ kind: "supply", chainKey: "solana", chainType: "SOLANA", tx: { from: SOLANA_USER, data: "AQ==" } }],
  },
  "withdraw to Solana": {
    ...WITHDRAW,
    receive: onSolana,
    toAddress: SOLANA_USER,
    payoutUnchecked: "rate_limit",
  },
  "withdraw on NEAR, registering the recipient": {
    ...WITHDRAW,
    chain: NEAR,
    address: "alice.near",
    receive: onNear,
    toAddress: "bob.near",
    payoutUnchecked: "rate_limit",
    steps: [
      {
        kind: "register",
        chainKey: "near",
        chainType: "NEAR",
        tx: nearTx("storage_deposit", "1250000000000000000000"),
      },
      { kind: "withdraw", chainKey: "near", chainType: "NEAR", tx: nearTx("send_message") },
    ],
  },
} satisfies Record<string, MmQuote>;
