import { moneyMarketConfig } from "@sodax/types";
import { keccak256, toHex } from "viem";
import { describe, expect, it } from "vitest";
import receipts from "./__fixtures__/track/hub-receipts.json" with { type: "json" };
import { POOL_EVENT_TOPICS, hasPoolEvent } from "./events.js";
import { MM_ACTIONS, type MmAction } from "./types.js";

// Aave v3's own events, as the lending pool on the hub emits them.
const SIGNATURES: Record<MmAction, string> = {
  supply: "Supply(address,address,address,uint256,uint16)",
  withdraw: "Withdraw(address,address,address,uint256)",
  borrow: "Borrow(address,address,address,uint256,uint8,uint256,uint16)",
  repay: "Repay(address,address,address,uint256,bool)",
};

const OTHER_WALLET = `0x${"7".repeat(40)}`;

describe("POOL_EVENT_TOPICS", () => {
  it.each(MM_ACTIONS)("is the hash of Aave's %s event", action => {
    expect(POOL_EVENT_TOPICS[action]).toBe(keccak256(toHex(SIGNATURES[action])));
  });
});

describe("hasPoolEvent", () => {
  it.each(MM_ACTIONS)("finds the pool's event for the hub wallet in a real %s", action => {
    const { receipt, hubWallet, reserve } = receipts[action];
    expect(hasPoolEvent(receipt, action, hubWallet, reserve)).toBe(true);
    // However the addresses are spelled.
    const upper = (address: string) => address.toUpperCase().replace("0X", "0x");
    expect(hasPoolEvent(receipt, action, upper(hubWallet), upper(reserve))).toBe(true);
  });

  it.each(MM_ACTIONS)("finds none for another wallet, reserve or action in a real %s", action => {
    const { receipt, hubWallet, reserve } = receipts[action];
    expect(hasPoolEvent(receipt, action, OTHER_WALLET, reserve)).toBe(false);
    expect(hasPoolEvent(receipt, action, hubWallet, OTHER_WALLET)).toBe(false);
    for (const other of MM_ACTIONS.filter(other => other !== action)) {
      expect(hasPoolEvent(receipt, other, hubWallet, reserve)).toBe(false);
    }
  });

  it("takes the event only from the lending pool itself", () => {
    const { receipt, hubWallet, reserve } = receipts.supply;
    const forged = {
      ...receipt,
      logs: receipt.logs.map(log =>
        log.address.toLowerCase() === moneyMarketConfig.lendingPool.toLowerCase()
          ? { ...log, address: OTHER_WALLET }
          : log,
      ),
    };
    expect(hasPoolEvent(forged, "supply", hubWallet, reserve)).toBe(false);
  });

  it("finds none in a reverted receipt, with no logs, or for a wallet or reserve that isn't an address", () => {
    const { receipt, hubWallet, reserve } = receipts.supply;
    expect(hasPoolEvent({ ...receipt, reverted: true }, "supply", hubWallet, reserve)).toBe(false);
    expect(hasPoolEvent({ reverted: false, logs: [] }, "supply", hubWallet, reserve)).toBe(false);
    expect(hasPoolEvent(receipt, "supply", "", reserve)).toBe(false);
    expect(hasPoolEvent(receipt, "supply", hubWallet, "")).toBe(false);
  });
});
