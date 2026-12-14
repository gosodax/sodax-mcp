import { describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";

const GOOD = "lsodaWEETH";
const NO_ASSET = vi.hoisted(() => ({
  name: "lsodaNOASSET",
  vault: `0x${"a1".repeat(20)}`,
  asset: `0x${"a2".repeat(20)}`,
}));

// The packaged vaults, plus one whose asset isn't a packaged token and one whose share token isn't.
vi.mock("@sodax/types", async importOriginal => {
  const actual = await importOriginal<typeof import("@sodax/types")>();
  const [good] = actual.leverageYieldVaults;
  return {
    ...actual,
    leverageYieldVaults: [
      ...actual.leverageYieldVaults,
      { ...good, ...NO_ASSET },
      { ...good, name: "lsodaNOSHARE", vault: `0x${"b1".repeat(20)}` },
    ],
  };
});

describe("the packaged vaults", () => {
  it("leave out a vault whose asset or share token isn't packaged, logged, and keep the rest", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    // Imported here, so a vault that can't be read fails this test rather than the file.
    const { VAULTS, resolveVault } = await import("./vaults.js");
    const { leverageYieldVaults } = await import("@sodax/types");
    expect(VAULTS.map(vault => vault.name)).toEqual(leverageYieldVaults.slice(0, -2).map(vault => vault.name));
    expect(resolveVault(GOOD)).toMatchObject({ name: GOOD, shareDecimals: 18 });
    expect(() => resolveVault(NO_ASSET.vault)).toThrow(expect.objectContaining({ code: "UNKNOWN_VAULT" }));
    expect(error.mock.calls.map(([fields]) => fields)).toEqual([
      { "vault.name": "lsodaNOASSET", "vault.address": NO_ASSET.vault, missing: "asset" },
      expect.objectContaining({ "vault.name": "lsodaNOSHARE", missing: "share token" }),
    ]);
  });
});
