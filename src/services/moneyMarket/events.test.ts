import { moneyMarketConfig } from "@sodax/types";
import { keccak256, toHex } from "viem";
import { describe, expect, it } from "vitest";
import receipts from "./__fixtures__/track/hub-receipts.json" with { type: "json" };
import { POOL_EVENT_TOPICS, poolEvent } from "./events.js";
import { MM_ACTIONS, type MmAction } from "./types.js";

// Aave v3's own events, as the lending pool on the hub emits them.
const SIGNATURES: Record<MmAction, string> = {
  supply: "Supply(address,address,address,uint256,uint16)",
  withdraw: "Withdraw(address,address,address,uint256)",
  borrow: "Borrow(address,address,address,uint256,uint8,uint256,uint16)",
  repay: "Repay(address,address,address,uint256,bool)",
};

// What each recorded hub transaction did, read off its own token transfers.
const AMOUNTS: Record<MmAction, bigint> = {
  supply: 0xc6ded0273ae6c0800n,
  withdraw: 0xa8f2af5140c906800n,
  borrow: 0x188d32dd9781cb600n,
  repay: 0x8ccca80500c38000n,
};

const OTHER_WALLET = `0x${"7".repeat(40)}`;

describe("POOL_EVENT_TOPICS", () => {
  it.each(MM_ACTIONS)("is the hash of Aave's %s event", action => {
    expect(POOL_EVENT_TOPICS[action]).toBe(keccak256(toHex(SIGNATURES[action])));
  });
});

describe("poolEvent", () => {
  it.each(MM_ACTIONS)("finds the pool's event for the hub wallet in a real %s", action => {
    const { receipt, hubWallet, reserve } = receipts[action];
    expect(poolEvent(receipt, action, hubWallet)).toEqual({ reserve, amount: AMOUNTS[action] });
    // However the address is spelled.
    expect(poolEvent(receipt, action, hubWallet.toUpperCase().replace("0X", "0x"))).toBeDefined();
  });

  it.each(MM_ACTIONS)("finds none for another wallet, or another action, in a real %s", action => {
    const { receipt, hubWallet } = receipts[action];
    expect(poolEvent(receipt, action, OTHER_WALLET)).toBeUndefined();
    for (const other of MM_ACTIONS.filter(other => other !== action)) {
      expect(poolEvent(receipt, other, hubWallet)).toBeUndefined();
    }
  });

  it("takes the event only from the lending pool itself", () => {
    const { receipt, hubWallet } = receipts.supply;
    const forged = {
      ...receipt,
      logs: receipt.logs.map(log =>
        log.address.toLowerCase() === moneyMarketConfig.lendingPool.toLowerCase()
          ? { ...log, address: OTHER_WALLET }
          : log,
      ),
    };
    expect(poolEvent(forged, "supply", hubWallet)).toBeUndefined();
  });

  it("finds none in a reverted receipt, with no logs, or for a wallet that isn't an address", () => {
    const { receipt, hubWallet } = receipts.supply;
    expect(poolEvent({ ...receipt, reverted: true }, "supply", hubWallet)).toBeUndefined();
    expect(poolEvent({ reverted: false, logs: [] }, "supply", hubWallet)).toBeUndefined();
    expect(poolEvent(receipt, "supply", "")).toBeUndefined();
  });
});
