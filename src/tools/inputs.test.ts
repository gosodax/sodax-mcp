import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { toChecksumAddress } from "./inputs.js";

const USDC = "0x29219dd400f2Bf60E5a23d13Be72B486D4038894";

describe("toChecksumAddress", () => {
  it("spells an address as viem does, whatever case it came in", () => {
    // A fixed walk through address space, so a failure repeats.
    for (let i = 1n; i <= 200n; i++) {
      const hex = ((i * 0x9e3779b97f4a7c15f39cc0605cedc8341082276bn) % (1n << 160n)).toString(16).padStart(40, "0");
      const expected = getAddress(`0x${hex}`);
      expect(toChecksumAddress(`0x${hex}`)).toBe(expected);
      expect(toChecksumAddress(`0x${hex.toUpperCase()}`)).toBe(expected);
      expect(toChecksumAddress(expected)).toBe(expected);
    }
  });

  it("takes surrounding spaces and an 0X prefix", () => {
    expect(toChecksumAddress(` ${USDC.toUpperCase()}\n`)).toBe(USDC);
  });

  it.each([
    ["a letter in the wrong case", USDC.replace("Bf", "bf")],
    ["a wrong digit in a checksummed address", USDC.replace(/4$/, "5")],
    ["a digit short", USDC.slice(0, -1)],
    ["no 0x", USDC.slice(2)],
    ["a Solana address", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"],
    ["nothing", ""],
  ])("refuses %s", (_what, text) => {
    expect(toChecksumAddress(text)).toBeUndefined();
  });
});
