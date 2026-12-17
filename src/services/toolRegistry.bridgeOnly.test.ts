import { describe, expect, it } from "vitest";
import { seedToolRegistry } from "../server.js";
import { getToolCounts } from "./toolRegistry.js";

describe("a server with only the bridge tools on", () => {
  it("counts the token lookup and balance tools as the bridge's, and no swap tool", () => {
    seedToolRegistry({ builder: false, swap: false, bridge: true, leverage: false, moneyMarket: false });
    expect(getToolCounts()).toMatchObject({ swap: 0, bridge: 6 });
  });
});
