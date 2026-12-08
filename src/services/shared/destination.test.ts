import { beforeEach, describe, expect, it, vi } from "vitest";
import { recipientReady, walletBalance } from "../sodax.js";
import { type Recipient, checkRecipient } from "./destination.js";

vi.mock("../sodax.js", () => ({ recipientReady: vi.fn(), walletBalance: vi.fn() }));

const near = (address: string, token = "NEAR"): Recipient => ({
  chainKey: "near",
  chainType: "NEAR",
  chainName: "NEAR",
  token: { address: token, symbol: token },
  address,
  amount: 1n,
  product: "swap",
});

describe("a NEAR recipient", () => {
  beforeEach(() => {
    vi.mocked(walletBalance).mockImplementation(async (_chainKey, address) => (address === "nobody.near" ? null : 1n));
    // Native NEAR needs no storage, so the SDK always calls it ready.
    vi.mocked(recipientReady).mockResolvedValue(true);
  });

  it("is refused where nobody holds the name yet: whoever registers it would get the payout", async () => {
    await expect(checkRecipient(near("nobody.near"))).rejects.toMatchObject({
      code: "INVALID_ADDRESS",
      details: { field: "toAddress" },
    });
    expect(walletBalance).toHaveBeenCalledWith("near", "nobody.near", { address: "NEAR" });
  });

  it("is taken where the account exists, and as an implicit account without a read", async () => {
    await expect(checkRecipient(near("alice.near"))).resolves.toBe("ok");
    vi.mocked(walletBalance).mockClear();
    await expect(checkRecipient(near("ab".repeat(32)))).resolves.toBe("ok");
    await expect(checkRecipient(near(`0x${"ab".repeat(20)}`))).resolves.toBe("ok");
    expect(walletBalance).not.toHaveBeenCalled();
  });

  it("is refused as missing even when its storage read failed, the account read answering last", async () => {
    vi.mocked(recipientReady).mockRejectedValue(new Error("rpc down"));
    vi.mocked(walletBalance).mockImplementation(() => new Promise(done => setTimeout(() => done(null), 5)));
    await expect(checkRecipient(near("nobody.near", "wrap.near"))).rejects.toMatchObject({
      code: "INVALID_ADDRESS",
      details: { field: "toAddress" },
    });
  });

  it("fails as the check's read when the account can't be read, never as missing", async () => {
    vi.mocked(walletBalance).mockRejectedValue(new Error("rpc down"));
    await expect(checkRecipient(near("alice.near"))).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
  });
});
