import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ARBITRUM,
  ARB_USDC,
  BASE,
  HUB_WALLET,
  RESERVES,
  packagedToken,
  row,
  sharesOf,
  summary,
  units,
} from "../services/moneyMarket/__fixtures__/reads.js";
import { prepareBorrow, prepareRepay, prepareSupply, prepareWithdraw } from "../services/moneyMarket/prepare.js";
import { clearMarketsCache } from "../services/moneyMarket/reserves.js";
import { type MmTrack, trackMoneyMarketWaiting } from "../services/moneyMarket/track.js";
import { ActionError } from "../services/shared/errors.js";
import { ask, pickOr } from "../services/shared/recovery.js";
import { mmReserves, mmUserSummary, spokeRateLimit, userHubWallet, vaultShares } from "../services/sodax.js";
import { MM_ASKED, MM_LOW, MM_READY, ACTION_ID as PREPARED_ID } from "./__fixtures__/moneyMarketResults.js";
import { mcpClient } from "./__fixtures__/swapClient.js";

const paysOut = vi.hoisted(() => ({ chains: ["0xa4b1.arbitrum", "0x2105.base"] }));
vi.mock("../services/sodax.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../services/sodax.js")>()),
  mmReserves: vi.fn(),
  mmUserSummary: vi.fn(),
  vaultShares: vi.fn(),
  spokeRateLimit: vi.fn(),
  userHubWallet: vi.fn(),
}));
vi.mock("../services/moneyMarket/track.js", () => ({ trackMoneyMarketWaiting: vi.fn() }));
vi.mock("../services/moneyMarket/prepare.js", () => ({
  prepareSupply: vi.fn(),
  prepareRepay: vi.fn(),
  prepareWithdraw: vi.fn(),
  prepareBorrow: vi.fn(),
}));
vi.mock("../services/moneyMarket/sources.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../services/moneyMarket/sources.js")>()),
  payoutChains: () => paysOut.chains,
}));

type ToolResult = Record<string, unknown> & { nextStep: string };

const OFF = { builder: false, swap: false, bridge: false, leverage: false, moneyMarket: false };

describe("the token tools, for the money market", () => {
  it("serve a money market connection alone, in its own list", async () => {
    const client = await mcpClient({ ...OFF, moneyMarket: true });
    const tools = (await client.listTools()).tools.filter(({ name }) => !name.startsWith("sodax_mm_"));
    expect(tools.map(({ name }) => name).sort()).toEqual(["sodax_get_balance", "sodax_resolve_token"]);
    for (const { inputSchema } of tools) {
      expect(inputSchema.properties?.for).toMatchObject({ enum: ["moneyMarket"] });
    }
    const described = (name: string) => tools.find(tool => tool.name === name)?.description;
    expect(described("sodax_resolve_token")).toContain("The money market tools take symbols themselves");
    // A supply and a repay check the balance themselves.
    expect(described("sodax_get_balance")).toContain(
      "one token's. Use this when the user isn't sure they hold enough.",
    );
    expect(described("sodax_get_balance")).not.toContain("don't check balances");
    const result = await client.callTool({
      name: "sodax_resolve_token",
      arguments: { chain: "arbitrum", query: "USDC" },
    });
    await client.close();
    const out = result.structuredContent as ToolResult;
    expect(out).toMatchObject({ status: "resolved", token: { symbol: "USDC" } });
    expect(out.nextStep).toContain("sodax_mm_markets");
  });

  it("name it as one more purpose next to the swap and bridge tools", async () => {
    const client = await mcpClient({ ...OFF, swap: true, bridge: true, moneyMarket: true });
    const { tools } = await client.listTools();
    await client.close();
    const lookup = tools.find(({ name }) => name === "sodax_resolve_token");
    expect(lookup?.inputSchema.properties?.for).toMatchObject({ enum: ["swap", "bridge", "moneyMarket"] });
    expect(lookup?.description).toContain("The swap, bridge and money market tools");
    expect(lookup?.description).toContain("with for: bridge for a bridge or for: moneyMarket for the money market");
    expect(tools.find(({ name }) => name === "sodax_get_balance")?.description).toContain(
      "The swap and bridge tools don't check balances; use this when the user isn't sure they hold enough, with for: bridge for a bridge's token or for: moneyMarket for a money market token.",
    );
  });

  it("come with instructions that say whose position is read", async () => {
    const client = await mcpClient({ ...OFF, moneyMarket: true });
    const instructions = client.getInstructions() ?? "";
    await client.close();
    expect(instructions).toContain("A position belongs to the chain and address it was supplied from");
    expect(instructions).toContain("carries nextAction");
    expect(instructions).not.toContain("sodax_get_user_position");
  });
});

const USER = "0x1234567890123456789012345678901234567890";

interface ChainRow {
  chain: { key: string; name: string };
  token: { symbol: string; address: string };
  supply?: { supported: boolean; room: string | null };
  payout?: { available: string; held: string; rateLimit: Record<string, string> | null } | null;
}
type ReserveOut = Record<string, unknown> & { symbol: string; chains?: ChainRow[]; onChains?: string[] };
type Out = ToolResult & {
  status: string;
  reserves: ReserveOut[];
  rows: Record<string, unknown>[];
  error?: { code: string };
  nextAction: { type: string };
};

async function call(name: string, args: Record<string, unknown>): Promise<Out> {
  const client = await mcpClient({ ...OFF, moneyMarket: true });
  // Listed first, so the client checks the result against the tool's output schema.
  await client.listTools();
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  return result.structuredContent as Out;
}

beforeEach(() => {
  clearMarketsCache();
  vi.mocked(mmReserves).mockReset().mockResolvedValue(RESERVES);
  vi.mocked(vaultShares)
    .mockReset()
    .mockImplementation(async vault => sharesOf(vault, { [ARBITRUM]: { room: units(250, 6), held: units(6001, 6) } }));
  vi.mocked(spokeRateLimit)
    .mockReset()
    .mockResolvedValue({ available: units(1000, 6), max: units(30_000, 6), ratePerSecond: 2_777_778n });
  vi.mocked(userHubWallet).mockReset().mockResolvedValue(HUB_WALLET);
  vi.mocked(mmUserSummary).mockReset().mockResolvedValue(summary());
});

describe("the money market's read tools", () => {
  it("are served with the token tools, as reads", async () => {
    const client = await mcpClient({ ...OFF, moneyMarket: true });
    const { tools } = await client.listTools();
    await client.close();
    const READS = ["sodax_mm_markets", "sodax_mm_position"];
    const reads = tools.filter(({ name }) => READS.includes(name));
    expect(reads.map(({ name }) => name).sort()).toEqual(READS);
    for (const { annotations } of reads) expect(annotations).toMatchObject({ readOnlyHint: true });
    const position = reads.find(({ name }) => name === "sodax_mm_position");
    expect(position?.inputSchema.required).toEqual(expect.arrayContaining(["address", "chain"]));
    expect(position?.description).toContain("A position belongs to the chain and address it was supplied from");
  });
});

describe("sodax_mm_markets", () => {
  it("lists every reserve in token units and percents, with its chains by name", async () => {
    const out = await call("sodax_mm_markets", {});
    expect(out.status).toBe("ok");
    expect(out.reserves.map(({ symbol }) => symbol)).toEqual(["sodaUSDC", "sodaETH", "sodahyTB"]);
    expect(out.reserves[0]).toMatchObject({
      symbol: "sodaUSDC",
      vault: ARB_USDC.vault,
      state: "open",
      readOnly: false,
      supplyApyPercent: 4.2,
      borrowApyPercent: 6.5,
      borrowingEnabled: true,
      collateral: true,
      ltvPercent: 75,
      liquidationThresholdPercent: 80,
      liquidity: "200000",
      supplied: "300000",
      supplyCap: "1000000",
      borrowed: "100000",
      borrowCap: "500000",
      priceUsd: 1,
    });
    expect(out.reserves[0].onChains).toContain("Arbitrum");
    expect(out.reserves[0]).not.toHaveProperty("chains");
    expect(out.reserves[1]).toMatchObject({ borrowCap: null });
    expect(out.reserves[2]).toMatchObject({ readOnly: true, onChains: [] });
    expect(out.nextAction).toEqual({ type: "done" });
    expect(out.nextStep).toContain("call sodax_mm_markets again with a chain or a token");
    expect(spokeRateLimit).not.toHaveBeenCalled();
    expect(vaultShares).not.toHaveBeenCalled();
  });

  it("lists bnUSD's reserve as readOnly, without the figures the pool's read gets wrong", async () => {
    const vault = packagedToken(ARBITRUM, "bnUSD").vault;
    vi.mocked(mmReserves).mockResolvedValue([{ ...RESERVES[0], vault, symbol: "sodabnUSD" }]);
    const [bnUsd] = (await call("sodax_mm_markets", {})).reserves;
    expect(bnUsd).toMatchObject({ symbol: "sodabnUSD", readOnly: true, onChains: [], supplyCap: "1000000" });
    for (const wrong of ["liquidity", "supplied", "borrowCap"]) expect(bnUsd).not.toHaveProperty(wrong);
    expect((await call("sodax_mm_markets", { action: "borrow" })).reserves).toEqual([]);
  });

  it("gives a chain's supply room and payout for one token, the smaller of the share and the rate limit", async () => {
    const out = await call("sodax_mm_markets", { chain: "arbitrum", token: "USDC" });
    expect(out.reserves).toHaveLength(1);
    expect(out.reserves[0].chains).toEqual([
      {
        chain: { key: ARBITRUM, name: "Arbitrum" },
        token: { symbol: "USDC", address: ARB_USDC.address },
        supply: { supported: true, room: "250" },
        payout: {
          available: "1000",
          held: "6001",
          rateLimit: { available: "1000", max: "30000", refillPerHour: "10000.0008" },
        },
      },
    ]);
    expect(out.nextStep).toContain("sodax_mm_supply_prepare");
    expect(spokeRateLimit).toHaveBeenCalledTimes(1);
  });

  it("shows a chain nothing is paid out to with a null payout", async () => {
    const out = await call("sodax_mm_markets", { token: "USDC" });
    const solana = out.reserves[0].chains?.find(({ chain }) => chain.key === "solana");
    expect(solana).toMatchObject({ supply: { supported: true, room: "1000" }, payout: null });
  });

  it("marks a payout to a chain off EVM as held but unchecked against its rate limit", async () => {
    paysOut.chains.push("solana");
    vi.mocked(spokeRateLimit).mockResolvedValue(null);
    const out = await call("sodax_mm_markets", { chain: "solana", token: "USDC" });
    paysOut.chains.pop();
    expect(out.reserves[0].chains?.[0].payout).toEqual({
      available: "5000",
      held: "5000",
      rateLimitUnchecked: true,
      rateLimit: null,
    });
    expect(out.nextStep).toContain("With rateLimitUnchecked the chain's rate limit can't be read here");
  });

  it("keeps the reserves open for an action", async () => {
    vi.mocked(mmReserves).mockResolvedValue([{ ...RESERVES[0], frozen: true }, RESERVES[1], RESERVES[2]]);
    const out = await call("sodax_mm_markets", { action: "supply" });
    expect(out.reserves.map(({ symbol }) => symbol)).toEqual(["sodaETH"]);
    clearMarketsCache();
    const all = await call("sodax_mm_markets", {});
    expect(all.reserves[0]).toMatchObject({ symbol: "sodaUSDC", state: "frozen" });
  });

  it("says so when nothing matches", async () => {
    const out = await call("sodax_mm_markets", { chain: "arbitrum", token: "NOPE" });
    expect(out).toMatchObject({ status: "ok", reserves: [] });
    expect(out.nextStep).toContain("No money market reserve matches");
  });

  it("refuses an unknown chain with the chains to pick from", async () => {
    const out = await call("sodax_mm_markets", { chain: "atlantis" });
    expect(out.error?.code).toBe("UNSUPPORTED_CHAIN");
  });

  it("fails as a chain read does when the pool can't be read, never as an empty list", async () => {
    vi.mocked(mmReserves).mockRejectedValue(new Error("rpc down"));
    const out = await call("sodax_mm_markets", {});
    expect(out.error?.code).toBe("CHAIN_UNAVAILABLE");
    expect(out).not.toHaveProperty("reserves");
  });
});

describe("sodax_mm_position", () => {
  it("reads what the chain's hub wallet supplied and borrowed, with its health factor", async () => {
    vi.mocked(mmUserSummary).mockResolvedValue(
      summary({
        healthFactor: 1.999,
        rows: [row({ borrowed: units(400), borrowedUsd: 400 }), row({ symbol: "dust", supplied: 3n, suppliedUsd: 0 })],
      }),
    );
    const out = await call("sodax_mm_position", { address: USER, chain: "arbitrum" });
    expect(userHubWallet).toHaveBeenCalledWith(ARBITRUM, USER);
    expect(mmUserSummary).toHaveBeenCalledWith(HUB_WALLET);
    expect(out).toMatchObject({
      status: "ok",
      chain: { key: ARBITRUM, name: "Arbitrum" },
      address: USER,
      hubWallet: HUB_WALLET,
      healthFactor: 1.99,
      collateralUsd: "1000.00",
      debtUsd: "400.00",
      availableToBorrowUsd: "350.00",
      loanToValuePercent: 75,
      liquidationThresholdPercent: 80,
      eModeCategoryId: 0,
    });
    expect(out.rows).toEqual([
      {
        symbol: "sodaUSDC",
        vault: ARB_USDC.vault,
        supplied: "1000",
        suppliedUsd: "1000.00",
        borrowed: "400",
        borrowedUsd: "400.00",
        usedAsCollateral: true,
        tokens: expect.arrayContaining([{ symbol: "USDC", address: ARB_USDC.address }]),
      },
    ]);
    expect(out.nextAction).toEqual({ type: "done" });
    expect(out.nextStep).toContain("A position belongs to the chain and address it was supplied from");
  });

  it("has a null health factor with no debt", async () => {
    vi.mocked(mmUserSummary).mockResolvedValue(summary({ healthFactor: null, debtUsd: 0, rows: [row()] }));
    const out = await call("sodax_mm_position", { address: USER, chain: "arbitrum" });
    expect(out).toMatchObject({ healthFactor: null, debtUsd: "0.00" });
    expect(out.nextStep).toContain("It has no debt");
  });

  it("says where a position sits when the address has none through that chain", async () => {
    vi.mocked(mmUserSummary).mockResolvedValue(
      summary({ healthFactor: null, collateralUsd: 0, debtUsd: 0, availableToBorrowUsd: 0, rows: [] }),
    );
    const out = await call("sodax_mm_position", { address: USER, chain: "base" });
    expect(out.rows).toEqual([]);
    expect(out.nextStep).toContain("no money market position through Base");
  });

  it("needs the chain: the same address has a position per chain", async () => {
    const client = await mcpClient({ ...OFF, moneyMarket: true });
    const result = await client.callTool({ name: "sodax_mm_position", arguments: { address: USER } });
    await client.close();
    expect(result.isError).toBe(true);
    expect(userHubWallet).not.toHaveBeenCalled();
  });

  it("refuses a 64-hex address before any read, as it may be a private key", async () => {
    const out = await call("sodax_mm_position", { address: `0x${"ab".repeat(32)}`, chain: "arbitrum" });
    expect(out.error?.code).toBe("SECRET_REJECTED");
    expect(userHubWallet).not.toHaveBeenCalled();
  });

  it("fails as a chain read does when the position can't be read", async () => {
    vi.mocked(mmUserSummary).mockRejectedValue(new Error("rpc down"));
    const out = await call("sodax_mm_position", { address: USER, chain: "arbitrum" });
    expect(out.error?.code).toBe("CHAIN_UNAVAILABLE");
  });
});

describe("the money market toolset", () => {
  const MM_TOOLS = [
    "sodax_mm_borrow_prepare",
    "sodax_mm_markets",
    "sodax_mm_position",
    "sodax_mm_repay_prepare",
    "sodax_mm_submit_and_track",
    "sodax_mm_supply_prepare",
    "sodax_mm_withdraw_prepare",
  ];
  const listed = async (toolsets: Parameters<typeof mcpClient>[0]) => {
    const client = await mcpClient(toolsets);
    const { tools } = await client.listTools();
    await client.close();
    return tools.filter(({ name }) => name.startsWith("sodax_mm_"));
  };

  it("serves seven tools when it is on, and none when it is off", async () => {
    const on = await listed({ ...OFF, moneyMarket: true });
    expect(on.map(({ name }) => name).sort()).toEqual(MM_TOOLS);
    expect(await listed({ ...OFF, builder: true, swap: true, bridge: true, leverage: true })).toEqual([]);
  });

  it("serves each prepare as a call that holds an action, with what the wallet signs said", async () => {
    const tools = await listed({ ...OFF, moneyMarket: true });
    const prepare = (action: string) => {
      const tool = tools.find(({ name }) => name === `sodax_mm_${action}_prepare`);
      if (!tool) throw new Error(`no ${action} prepare`);
      expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
      expect(tool.description).toContain("This server never signs or moves funds");
      expect(tool.description).toContain("(expiresAt)");
      return { ...tool, args: Object.keys(tool.inputSchema.properties ?? {}).sort() };
    };
    for (const action of ["supply", "repay"]) {
      const tool = prepare(action);
      expect(tool.args).toEqual(["address", "amount", "chain", "token"]);
      expect(tool.inputSchema.required).toEqual(expect.arrayContaining(["address", "amount", "chain", "token"]));
      expect(tool.description).toContain("an approve if the allowance is short, then a deposit");
    }
    for (const action of ["withdraw", "borrow"]) {
      const tool = prepare(action);
      expect(tool.args).toEqual([
        "acceptLowHealthFactor",
        "address",
        "amount",
        "chain",
        "toAddress",
        "toChain",
        "token",
      ]);
      expect(tool.inputSchema.required).toEqual(expect.arrayContaining(["address", "amount", "chain", "token"]));
      expect(tool.inputSchema.required).not.toContain("toChain");
      expect(tool.description).toContain("one message from the wallet to its SODAX account");
      expect(tool.description).toContain("no token leaves the wallet");
      expect(tool.description).toContain("toAddress is then required unless both are EVM chains");
      expect(tool.description).toContain("from Solana, Sui, Stellar, NEAR or Injective");
    }
    for (const action of ["repay", "withdraw", "borrow"]) {
      expect(prepare(action).description).toContain(
        "signed on the chain and from the address the position was supplied from",
      );
    }
    expect(prepare("repay").description).toContain("may leave dust owed");
  });
});

describe("the prepare tools", () => {
  const ARGS = { chain: "arbitrum", token: "USDC", amount: "5", address: USER };
  type Prepared = Out & { actionId?: string; steps?: unknown[]; nextAction: Record<string, unknown> };
  const prepared = (name: string, args: Record<string, unknown>) => call(name, args) as Promise<Prepared>;

  beforeEach(() => {
    vi.mocked(prepareSupply).mockReset().mockResolvedValue(MM_READY.supply);
    vi.mocked(prepareRepay).mockReset().mockResolvedValue(MM_READY["repay, max"]);
    vi.mocked(prepareWithdraw).mockReset().mockResolvedValue(MM_READY.withdraw);
    vi.mocked(prepareBorrow).mockReset().mockResolvedValue(MM_READY.borrow);
  });

  it("return a supply's steps with the wallet send that tracks it", async () => {
    const out = await prepared("sodax_mm_supply_prepare", { ...ARGS, amount: 5 });
    expect(prepareSupply).toHaveBeenCalledExactlyOnceWith(ARGS);
    expect(out).toMatchObject({ status: "ready", action: "supply", actionId: PREPARED_ID, terminal: false });
    expect(out.steps).toHaveLength(2);
    expect(out.nextAction).toMatchObject({
      type: "wallet_send",
      batchAt: "batch",
      afterSend: { tool: "sodax_mm_submit_and_track", args: { actionId: PREPARED_ID }, needs: "txHash" },
    });
  });

  it('pass a repay of "max" on as it is', async () => {
    const out = await prepared("sodax_mm_repay_prepare", { ...ARGS, amount: "max" });
    expect(prepareRepay).toHaveBeenCalledExactlyOnceWith({ ...ARGS, amount: "max" });
    expect(out.nextStep).toContain("may leave a little dust owed");
  });

  it("pass a payout's chain and recipient on, and the user's yes for the prepare to decide on", async () => {
    const to = { toChain: "base", toAddress: USER };
    await prepared("sodax_mm_withdraw_prepare", { ...ARGS, ...to, acceptLowHealthFactor: true });
    expect(prepareWithdraw).toHaveBeenCalledExactlyOnceWith({ ...ARGS, ...to, acceptLowHealthFactor: true });
    const out = await prepared("sodax_mm_borrow_prepare", ARGS);
    expect(prepareBorrow).toHaveBeenCalledExactlyOnceWith(ARGS);
    expect(out.nextAction).toMatchObject({ type: "wallet_send", confirm: { kind: "moneyMarket", action: "borrow" } });
  });

  it.each(["withdraw", "borrow"] as const)(
    "ask before a %s that leaves the health factor under 1.5, as the prepare returned it",
    async action => {
      const tool = `sodax_mm_${action}_prepare`;
      vi.mocked(action === "withdraw" ? prepareWithdraw : prepareBorrow).mockImplementation(async input =>
        input.acceptLowHealthFactor ? MM_LOW[action] : MM_ASKED[action],
      );
      const asked = await prepared(tool, ARGS);
      expect(asked).toMatchObject({
        status: "confirm",
        action,
        terminal: false,
        confirm: { reason: "low_health_factor", below: 1.5 },
        healthFactor: { before: 2, after: 1.499 },
        nextAction: { type: "ask_user", options: [{ call: { tool, args: { acceptLowHealthFactor: true } } }] },
      });
      for (const held of ["steps", "batch", "actionId", "expiresAt"]) expect(asked).not.toHaveProperty(held);

      const [option] = asked.nextAction.options as { call: { args: Record<string, unknown> } }[];
      const agreed = await prepared(tool, option.call.args);
      expect(agreed).toMatchObject({ status: "ready", actionId: PREPARED_ID, nextAction: { type: "wallet_send" } });
      expect(agreed.steps).toHaveLength(1);
    },
  );

  it("return a refusal with the amount that fits as the next call", async () => {
    vi.mocked(prepareSupply).mockRejectedValue(
      new ActionError("AMOUNT_TOO_LARGE", "The wallet holds 3 USDC on Arbitrum, less than the 5 USDC asked.", {
        details: { reason: "balance", field: "amount", maxAmount: "3" },
        recovery: pickOr("amount", [{ label: "3 USDC", args: { amount: "3" } }], "Do you want 3 USDC instead?"),
      }),
    );
    const out = await prepared("sodax_mm_supply_prepare", ARGS);
    expect(out).toMatchObject({ status: "error", error: { code: "AMOUNT_TOO_LARGE", maxAmount: "3" } });
    expect(out.nextAction).toMatchObject({
      type: "ask_user",
      options: [{ label: "3 USDC", call: { tool: "sodax_mm_supply_prepare", args: { ...ARGS, amount: "3" } } }],
    });
  });
});

describe("sodax_mm_submit_and_track", () => {
  const TRACK = "sodax_mm_submit_and_track";
  const TX = `0x${"a".repeat(64)}`;
  const HUB_TX = `0x${"1".repeat(64)}`;
  const ACTION_ID = "6f1c2d3e-4b5a-4c6d-8e7f-901234567890";
  const ARGS = { txHash: TX, actionId: ACTION_ID };
  const CHAIN = { key: ARBITRUM, name: "Arbitrum" };
  const sent = { ...ARGS, action: "supply", chain: CHAIN } as const;
  const tracks = (result: MmTrack) => vi.mocked(trackMoneyMarketWaiting).mockReset().mockResolvedValue(result);

  it("is served as a call that writes nothing a repeat changes, and takes the two arguments", async () => {
    const client = await mcpClient({ ...OFF, moneyMarket: true });
    const tool = (await client.listTools()).tools.find(({ name }) => name === TRACK);
    await client.close();
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(tool?.inputSchema.required).toEqual(expect.arrayContaining(["txHash", "actionId"]));
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(["actionId", "txHash"]);
    expect(tool?.description).toContain("its first call is what hands the transaction to the SODAX relay");
    expect(tool?.description).toContain("safe to call again");
    expect(tool?.description).toContain("never signs or moves funds");
  });

  it("returns the state with a call to itself while the action is on its way", async () => {
    tracks({ ...sent, status: "in_progress", stage: "relaying", retryAfterSec: 15 });
    const out = await call(TRACK, ARGS);
    expect(trackMoneyMarketWaiting).toHaveBeenCalledExactlyOnceWith(ARGS);
    expect(out).toMatchObject({
      ...ARGS,
      action: "supply",
      status: "in_progress",
      stage: "relaying",
      terminal: false,
      nextAction: { type: "call_tool", tool: TRACK, args: ARGS, afterSec: 15 },
    });
  });

  it("ends a supply the pool took by pointing at the position", async () => {
    tracks({ ...sent, status: "delivered", arrival: "confirmed", hubTxHash: HUB_TX });
    const out = await call(TRACK, ARGS);
    expect(out).toMatchObject({ status: "delivered", terminal: true, outcome: "succeeded", hubTxHash: HUB_TX });
    expect(out.nextStep).toContain("sodax_mm_position");
  });

  it("hands an action the pool didn't do to a person, with what sits in the hub wallet", async () => {
    const stranded = { amount: "1.5", symbol: "USDC", hubWallet: HUB_WALLET };
    tracks({ ...sent, status: "needs_support", reason: "hub_refused", alerted: true, stranded });
    const out = await call(TRACK, ARGS);
    expect(out).toMatchObject({ status: "needs_support", reason: "hub_refused", stranded, terminal: true });
    expect(out).toMatchObject({ outcome: "held", nextAction: { type: "done", outcome: "held" } });
    expect(out.nextStep).toContain("1.5 USDC");
  });

  it("asks for the hash again when it isn't the action's, naming the actionId", async () => {
    vi.mocked(trackMoneyMarketWaiting)
      .mockReset()
      .mockRejectedValue(
        new ActionError("INVALID_TX_HASH", "That transaction on Arbitrum isn't a SODAX money market action.", {
          details: { field: "txHash", reason: "no_log" },
          recovery: ask("txHash"),
        }),
      );
    const out = await call(TRACK, ARGS);
    expect(out).toMatchObject({ status: "error", error: { code: "INVALID_TX_HASH" }, terminal: false });
    expect(out.nextAction).toMatchObject({ type: "ask_user", answer: { call: { tool: TRACK } } });
    expect(JSON.stringify(out.nextAction)).toContain(ACTION_ID);
    expect(out.nextStep).not.toMatch(/quoteId|bridgeId/);
  });

  it("refuses an actionId that isn't one before anything is read", async () => {
    vi.mocked(trackMoneyMarketWaiting).mockReset();
    const client = await mcpClient({ ...OFF, moneyMarket: true });
    const result = await client.callTool({ name: TRACK, arguments: { txHash: TX, actionId: "not-an-id" } });
    await client.close();
    expect(result.isError).toBe(true);
    expect(trackMoneyMarketWaiting).not.toHaveBeenCalled();
  });
});
