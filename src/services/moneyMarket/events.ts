/**
 * The lending pool's own events in a hub receipt: the proof that the hub ran an action, which the relay's `executed`
 * alone isn't. Matched by topic, with no ABI decoder at runtime.
 */

import { moneyMarketConfig } from "@sodax/types";
import { sameHex } from "../../constants.js";
import type { EvmReceipt } from "../sodax.js";
import type { MmAction } from "./types.js";

/** Each action's event on the pool, by its first topic. */
export const POOL_EVENT_TOPICS: Record<MmAction, string> = {
  // Supply(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint16 indexed referralCode)
  supply: "0x2b627736bca15cd5381dcf80b0bf11fd197d01a037c52b927a881a10fb73ba61",
  // Withdraw(address indexed reserve, address indexed user, address indexed to, uint256 amount)
  withdraw: "0x3115d1449a7b732c986cba18244e897a450f61e1bb8d589cd2e69e6c8924f9f7",
  // Borrow(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint8 interestRateMode, uint256 borrowRate, uint16 indexed referralCode)
  borrow: "0xb3d084820fb1a9decffb176436bd02558d15fac9b0ddfed8c465bc7359d7dce0",
  // Repay(address indexed reserve, address indexed user, address indexed repayer, uint256 amount, bool useATokens)
  repay: "0xa534c8dbe71f871f9f3530e97a74601fea17b426cae02e1c5aee42c96c784051",
};

/** Which data word holds the amount: `Supply` and `Borrow` put the unindexed `user` before it. */
const AMOUNT_WORD: Record<MmAction, number> = { supply: 1, borrow: 1, withdraw: 0, repay: 0 };

/** The pool's event for an action, as far as its topics and its amount say. */
export interface PoolEvent {
  /** The pool reserve it names (topic 1): for bnUSD, the debt token's reserve, not the vault. */
  reserve: string;
  /** The event's amount, in that reserve's base units. */
  amount: bigint;
}

const WORD = /^[0-9a-f]{64}$/i;

/** An address as a topic holds it: left-padded to 32 bytes. `undefined` for anything that isn't 20 bytes of hex. */
function addressTopic(address: string): string | undefined {
  const hex = address.replace(/^0x/i, "");
  return /^[0-9a-f]{40}$/i.test(hex) ? `0x${hex.padStart(64, "0")}` : undefined;
}

/**
 * The pool's event for `action` naming `hubWallet` in a hub receipt, or `undefined` when it carries none: the hub ran
 * the packet and the pool did not do the action. The hub wallet is topic 2 of all four: whom a supply or a borrow is
 * on behalf of, and the `user` whose position a withdraw or a repay changes. Only the pool's own logs count.
 */
export function poolEvent(receipt: EvmReceipt, action: MmAction, hubWallet: string): PoolEvent | undefined {
  const wallet = addressTopic(hubWallet);
  if (!wallet || receipt.reverted) return undefined;
  for (const { address, topics, data } of receipt.logs) {
    const [signature, reserve, named] = topics;
    if (!signature || !reserve || !named) continue;
    if (!sameHex(address, moneyMarketConfig.lendingPool) || !sameHex(signature, POOL_EVENT_TOPICS[action])) continue;
    if (!sameHex(named, wallet)) continue;
    const start = 2 + AMOUNT_WORD[action] * 64;
    const amount = data.slice(start, start + 64);
    // An event of that signature whose data isn't laid out as Aave's is not the pool's own.
    if (!WORD.test(amount)) continue;
    return { reserve: `0x${reserve.slice(-40)}`, amount: BigInt(`0x${amount}`) };
  }
  return undefined;
}
