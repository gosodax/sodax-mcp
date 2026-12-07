/** Prepared money market actions as the service returns them, for decisions and tools to be tested on. Not built. */

import type { MmConfirm, MmQuestion, MmQuote } from "../../services/moneyMarket/types.js";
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
  toAddress: USER,
  healthFactor: { before: null, after: 3.2 },
  steps: [{ kind: "borrow", chainId: 42161, tx: tx(CONNECTION) }],
};
const LOW = { before: 2, after: 1.499 };

/** One ready result per action, and the ones only some have: no approve, "max", a health factor under the warn line. */
export const MM_READY = {
  supply: SUPPLY,
  "supply, approved": { ...SUPPLY, steps: SUPPLY.steps.slice(1), batch: undefined },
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
  withdraw: WITHDRAW,
  "withdraw, max": { ...WITHDRAW, receive: onArbitrum, max: true, healthFactor: { before: null, after: null } },
  borrow: BORROW,
} satisfies Record<string, MmQuote>;

/** A withdraw and a borrow that leave the health factor under the warn line, prepared once the user agreed. */
export const MM_LOW = {
  withdraw: {
    ...WITHDRAW,
    healthFactor: LOW,
    confirm: { reason: "low_health_factor", below: 1.5, healthFactor: LOW },
  },
  borrow: { ...BORROW, healthFactor: LOW, confirm: { reason: "low_health_factor", below: 1.5, healthFactor: LOW } },
  "withdraw, max": {
    ...WITHDRAW,
    max: true,
    healthFactor: LOW,
    confirm: { reason: "low_health_factor", below: 1.5, healthFactor: LOW },
  },
} satisfies Record<string, MmQuote>;

/** The question the same prepare returns before the user agreed: nothing to sign or track. */
const asked = (quote: MmQuote & { confirm: MmConfirm }): MmQuestion => {
  const { steps: _steps, batch: _batch, actionId: _id, expiresAt: _at, expiresInSec: _sec, ...shown } = quote;
  return { ...shown, status: "confirm" };
};
export const MM_ASKED = {
  withdraw: asked(MM_LOW.withdraw),
  borrow: asked(MM_LOW.borrow),
  "withdraw, max": asked(MM_LOW["withdraw, max"]),
} satisfies Record<keyof typeof MM_LOW, MmQuestion>;

const SOLANA = { key: "solana", name: "Solana" };
const SOLANA_USER = "7pDfGNrY3Be2yYW496rYzLQHVJzMDUyTWK2eguhZkPAx";
const onSolana = {
  chain: SOLANA,
  symbol: "USDC",
  address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  amount: "5",
};

/** Off EVM: one raw step for the family's wallet, and a payout whose chain's rate limit can't be read. */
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
} satisfies Record<string, MmQuote>;
