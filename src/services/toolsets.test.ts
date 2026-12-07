import { describe, expect, it } from "vitest";
import { KEYED_TOOLSETS, TOOLSET_SCOPES, readSwitch, readSwitches } from "./toolsets.js";

describe("the swap kill switch", () => {
  it.each([
    [undefined, true],
    ["", true],
    ["true", true],
    [" TRUE ", true],
    ["false", false],
    [" False ", false],
  ])("%j → %j", (value, expected) => {
    expect(readSwitch("swap", { SODAX_SWAP_TOOLS_ENABLED: value })).toBe(expected);
  });

  it("stops on anything else, so a typo can't flip the gate", () => {
    expect(() => readSwitch("swap", { SODAX_SWAP_TOOLS_ENABLED: "yes" })).toThrow("SODAX_SWAP_TOOLS_ENABLED");
  });
});

describe("the bridge kill switch", () => {
  it.each([
    [undefined, false],
    ["", false],
    ["true", true],
    [" TRUE ", true],
    ["false", false],
  ])("reads %j as %s", (value, expected) => {
    expect(readSwitch("bridge", { SODAX_BRIDGE_TOOLS_ENABLED: value })).toBe(expected);
  });

  it("stops the server on anything else", () => {
    expect(() => readSwitch("bridge", { SODAX_BRIDGE_TOOLS_ENABLED: "yes" })).toThrow(
      'SODAX_BRIDGE_TOOLS_ENABLED must be "true" or "false"',
    );
  });
});

describe("readSwitches", () => {
  it("reads every kill switch, each with its own default", () => {
    expect(readSwitches({})).toEqual({ swap: true, bridge: false, leverage: false, moneyMarket: false });
    expect(readSwitches({ SODAX_SWAP_TOOLS_ENABLED: " False ", SODAX_BRIDGE_TOOLS_ENABLED: "TRUE" })).toEqual({
      swap: false,
      bridge: true,
      leverage: false,
      moneyMarket: false,
    });
    expect(readSwitches({ SODAX_LEVERAGE_TOOLS_ENABLED: "true" })).toMatchObject({
      leverage: true,
      moneyMarket: false,
    });
    expect(readSwitches({ SODAX_MONEY_MARKET_TOOLS_ENABLED: "true" })).toEqual({
      swap: true,
      bridge: false,
      leverage: false,
      moneyMarket: true,
    });
  });

  it("stops on a value that is neither, naming the variable", () => {
    expect(() => readSwitches({ SODAX_SWAP_TOOLS_ENABLED: "on" })).toThrow(
      'SODAX_SWAP_TOOLS_ENABLED must be "true" or "false"',
    );
    expect(() => readSwitches({ SODAX_BRIDGE_TOOLS_ENABLED: "1" })).toThrow(
      'SODAX_BRIDGE_TOOLS_ENABLED must be "true" or "false"',
    );
  });
});

describe("the keyed toolsets", () => {
  it("are the table's keyed entries, in its order, each with its scopes", () => {
    expect(KEYED_TOOLSETS).toEqual(["swap", "bridge", "leverage", "moneyMarket"]);
    expect(TOOLSET_SCOPES).toEqual({
      swap: ["swaps:read", "swaps:write"],
      bridge: ["bridge:read", "bridge:write"],
      leverage: ["swaps:read", "swaps:write"],
      moneyMarket: ["swaps:read", "swaps:write"],
    });
  });
});
