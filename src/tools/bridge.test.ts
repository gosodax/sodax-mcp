import { EvmHubProvider } from "@sodax/sdk";
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeRecords } from "../services/bridge/records.js";
import { catalogFetch } from "../services/shared/__fixtures__/catalog.js";
import { clearBalanceCache } from "../services/shared/balance.js";
import {
  approveCalldata,
  bridgeLimit,
  initSodax,
  sdkBridge,
  swapContractFor,
  walletBalance,
} from "../services/sodax.js";
import { bridgeClient, mcpClient } from "./__fixtures__/swapClient.js";

// The hub reads are scripted; the builds, rebuilds and checks run on the real SDK.
vi.mock("../services/sodax.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/sodax.js")>();
  return {
    ...actual,
    bridgeLimit: vi.fn(),
    walletBalance: vi.fn(),
    sdkBridge: vi.fn(actual.sdkBridge),
  };
});

const actual = await vi.importActual<typeof import("../services/sodax.js")>("../services/sodax.js");
await initSodax();

const USER = "0x1234567890123456789012345678901234567890";
const ICON_USER = `hx${"1".repeat(40)}`;
const HUB_WALLET = `0x${"c".repeat(40)}` as const;
const ARB_USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ARB_TO_BASE = { fromChain: "arbitrum", fromToken: "USDC", toChain: "base", toToken: "USDC", amount: "5" };

let fetchSpy: MockInstance<typeof fetch>;

beforeEach(() => {
  clearBalanceCache();
  vi.spyOn(EvmHubProvider.prototype, "getUserHubWalletAddress").mockResolvedValue(HUB_WALLET);
  vi.mocked(bridgeLimit).mockResolvedValue({ amount: 10n ** 12n, decimals: 6, type: "DEPOSIT_LIMIT" });
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(sdkBridge).mockImplementation(actual.sdkBridge);
});

/** The Bridge API answering as an honest one does: the SDK's own build, and the allowance given. */
function bridgeApi({ allowance = true }: { allowance?: boolean } = {}) {
  fetchSpy.mockImplementation(async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    if (url.endsWith("/allowance/check")) return Response.json({ valid: allowance });
    if (url.endsWith("/approve")) {
      // From Sonic the user's hub wallet pulls the token; from a spoke, the asset manager the deposit calls.
      const spender = body.srcChainKey === "sonic" ? HUB_WALLET : (swapContractFor(body.srcChainKey) as string);
      const tx = { from: body.srcAddress, to: body.inputToken, value: "0" };
      return Response.json({
        tx: { ...tx, data: approveCalldata(body.inputToken, spender, BigInt(body.inputAmount)) },
      });
    }
    if (url.endsWith("/intents")) {
      const { tx, relayData } = await actual.sdkBridge({
        srcChainKey: body.srcChainKey,
        srcAddress: body.srcAddress,
        srcToken: body.inputToken,
        amount: BigInt(body.inputAmount),
        dstChainKey: body.dstChainKey,
        dstToken: body.outputToken,
        recipient: body.dstAddress,
      });
      const { value, ...rest } = tx as { value: bigint };
      return Response.json({ tx: { ...rest, value: value.toString() }, relayData });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

async function call(name: string, args: Record<string, unknown>) {
  const client = await bridgeClient();
  // Listed first, so the client checks every result, errors included, against the tool's output schema.
  await client.listTools();
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  return { isError: result.isError, out: result.structuredContent as ToolResult };
}

/** The fields these tests read off any bridge or token tool result. */
type ToolResult = Record<string, unknown> & {
  status: string;
  nextStep: string;
  terminal: boolean;
  nextAction: Record<string, unknown>;
  error: Record<string, unknown> & { code: string; message: string };
  bridgeId: string;
  steps: { kind: string; approves?: { spender: string }; tx: { data: string } }[];
};

describe("the bridge profile", () => {
  it("serves the bridge tools with the token lookup and balance read, and nothing else", async () => {
    const client = await bridgeClient();
    const { tools } = await client.listTools();
    await client.close();
    expect(tools.map(tool => tool.name).sort()).toEqual([
      "sodax_bridge_prepare",
      "sodax_bridge_preview",
      "sodax_bridge_submit_and_track",
      "sodax_bridge_tokens",
      "sodax_get_balance",
      "sodax_resolve_token",
    ]);
  });

  it("registers the shared tools once next to the swap tools", async () => {
    const client = await mcpClient({ builder: false, swap: true, bridge: true, leverage: false, moneyMarket: false });
    const names = (await client.listTools()).tools.map(tool => tool.name);
    await client.close();
    expect(names.filter(name => name === "sodax_resolve_token")).toHaveLength(1);
    expect(names).toContain("sodax_swap_prepare");
    expect(names).toContain("sodax_bridge_prepare");
  });
});

describe("sodax_bridge_prepare", () => {
  it("returns the approve and the bridge, to confirm, then send, then track by bridgeId", async () => {
    bridgeApi({ allowance: false });
    const { isError, out } = await call("sodax_bridge_prepare", { ...ARB_TO_BASE, fromAddress: USER });
    expect(isError).toBeFalsy();
    expect(out).toMatchObject({
      status: "ready",
      from: { symbol: "USDC", amount: "5", address: ARB_USDC },
      to: { symbol: "USDC", amount: "5", address: BASE_USDC },
      toAddress: USER,
      terminal: false,
    });
    expect(out.steps.map((step: { kind: string }) => step.kind)).toEqual(["approve", "bridge"]);
    expect(out.steps[0]?.approves?.spender.toLowerCase()).toBe(
      (swapContractFor("0xa4b1.arbitrum") as string).toLowerCase(),
    );
    expect(out.nextAction).toMatchObject({
      type: "wallet_send",
      confirm: {
        kind: "bridge",
        bridgeId: out.bridgeId,
        send: { amount: "5", symbol: "USDC", chain: "0xa4b1.arbitrum" },
        receive: { amount: "5", symbol: "USDC", chain: "0x2105.base" },
        recipient: USER,
        approve: { amount: "5", symbol: "USDC" },
      },
      chain: "0xa4b1.arbitrum",
      stepsAt: "steps",
      batchAt: "batch",
      afterSend: { tool: "sodax_bridge_submit_and_track", args: { bridgeId: out.bridgeId }, needs: "txHash" },
    });
    // A wallet that batches sends the approve and the bridge as one atomic wallet_sendCalls.
    expect(out.batch).toEqual({
      replaces: ["approve", "bridge"],
      method: "wallet_sendCalls",
      params: [{ version: "2.0.0", chainId: "0xa4b1", from: USER, atomicRequired: true }],
    });
    expect(out.nextStep).toContain("or the batch if the wallet batches (sodax://next-action says how)");
    expect(out.nextStep.length).toBeLessThan(900);
    // Kept for track: the chains, the sender and the relay data checked.
    expect(await bridgeRecords.get(out.bridgeId)).toMatchObject({
      srcChainKey: "0xa4b1.arbitrum",
      dstChainKey: "0x2105.base",
      srcAddress: USER,
      relayData: { address: HUB_WALLET },
    });
    // No partner fee is a fee of 0, said as such; the bridge step names the hub wallet it goes through.
    expect(out).toMatchObject({
      partnerFee: { amount: "0", symbol: "USDC" },
      nextAction: { confirm: { partnerFee: { amount: "0", symbol: "USDC" } } },
      steps: [{ kind: "approve" }, { kind: "bridge", bridges: { hubWallet: HUB_WALLET, checkedAgainst: "sdk" } }],
    });
  });

  it("reads the sender's balance and warns of a short one, never refusing", async () => {
    bridgeApi();
    // 1.5 USDC and no ETH for gas.
    vi.mocked(walletBalance).mockImplementation(async (_, __, token) => (token.address === ARB_USDC ? 1_500_000n : 0n));
    const { isError, out } = await call("sodax_bridge_prepare", { ...ARB_TO_BASE, fromAddress: USER });
    expect(isError).toBeFalsy();
    expect(out).toMatchObject({ status: "ready", balance: { token: "1.5", native: "0" } });
    expect(out).toMatchObject({
      warnings: ["balance_short", "no_gas"],
      // The recipient defaults to the sender's own address on Base.
      nextAction: { confirm: { warnings: ["balance_short", "no_gas", "own_address_other_chain"] } },
    });
    expect(out.nextStep).toContain("less than the 5 to send, so the bridge would fail");
    expect(out.nextStep).toContain("no ETH on Arbitrum for gas");
  });

  it("prepares a bridge whose balance can't be read, saying it wasn't checked", async () => {
    bridgeApi();
    vi.mocked(walletBalance).mockRejectedValue(new Error("rpc down"));
    const { isError, out } = await call("sodax_bridge_prepare", { ...ARB_TO_BASE, fromAddress: USER });
    expect(isError).toBeFalsy();
    expect(out.status).toBe("ready");
    expect(out).not.toHaveProperty("balance");
    expect(out.warnings).toEqual(["balance_unchecked"]);
    expect(out.nextStep).toContain("couldn't be read");
  });

  it("offers no batch without an approve, nor from Sonic", async () => {
    bridgeApi();
    const approved = await call("sodax_bridge_prepare", { ...ARB_TO_BASE, fromAddress: USER });
    expect(approved.out.steps.map(step => step.kind)).toEqual(["bridge"]);
    expect(approved.out.batch).toBeUndefined();
    expect(approved.out.nextAction).not.toHaveProperty("batchAt");
    bridgeApi({ allowance: false });
    const fromSonic = await call("sodax_bridge_prepare", { ...ARB_TO_BASE, fromChain: "sonic", fromAddress: USER });
    expect(fromSonic.isError).toBeFalsy();
    expect(fromSonic.out.steps.map(step => step.kind)).toEqual(["approve", "bridge"]);
    expect(fromSonic.out.batch).toBeUndefined();
    expect(fromSonic.out.nextStep).not.toContain("the batch if the wallet batches");
    // From Sonic the deposit's calldata is kept: nothing in its logs tells this build's transaction from another's.
    expect(await bridgeRecords.get(fromSonic.out.bridgeId)).toMatchObject({
      depositCalldata: fromSonic.out.steps[1].tx.data,
    });
    expect(await bridgeRecords.get(approved.out.bridgeId)).not.toHaveProperty("depositCalldata");
  });

  it("refuses an Ethereum-style NEAR sender in a bridge's own words", async () => {
    const { out } = await call("sodax_bridge_prepare", {
      ...ARB_TO_BASE,
      fromChain: "near",
      fromAddress: `0x${"a".repeat(40)}`,
      toAddress: USER,
    });
    expect(out.error).toMatchObject({
      code: "INVALID_ADDRESS",
      message: "Bridges from an Ethereum-style (0x) NEAR account aren't supported here.",
      field: "fromAddress",
    });
  });

  it("asks for the sender's wallet before building anything", async () => {
    const { isError, out } = await call("sodax_bridge_prepare", { ...ARB_TO_BASE, toToken: "USDC" });
    expect(isError).toBe(true);
    expect(out.error).toMatchObject({ code: "INVALID_ADDRESS", missing: ["fromAddress"] });
    // The same prepare, with the caller's own arguments, once the user gives the address.
    expect(out.nextAction).toMatchObject({
      type: "ask_user",
      answer: { fields: [{ name: "fromAddress" }], call: { tool: "sodax_bridge_prepare", args: ARB_TO_BASE } },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("offers the tokens a pair without a shared vault does bridge to", async () => {
    const { out } = await call("sodax_bridge_prepare", { ...ARB_TO_BASE, toToken: "native", fromAddress: USER });
    expect(out.error).toMatchObject({ code: "BRIDGE_REJECTED", reason: "not_bridgeable" });
    expect(out.nextAction).toMatchObject({
      type: "ask_user",
      options: [
        {
          label: "USDC on Base",
          // The same prepare with the option's token: every argument, none to carry over.
          call: {
            tool: "sodax_bridge_prepare",
            args: { ...ARB_TO_BASE, fromAddress: USER, toChain: "0x2105.base", toToken: BASE_USDC },
          },
        },
      ],
    });
  });

  it("asks for a smaller amount above what the route takes now", async () => {
    vi.mocked(bridgeLimit).mockResolvedValue({ amount: 4_000_000n, decimals: 6, type: "WITHDRAWAL_LIMIT" });
    const { out } = await call("sodax_bridge_prepare", { ...ARB_TO_BASE, fromAddress: USER });
    expect(out.error).toMatchObject({ code: "BRIDGE_REJECTED", reason: "above_limit", maxAmount: "4" });
    const { amount: _asked, ...rest } = ARB_TO_BASE;
    expect(out.nextAction).toMatchObject({
      type: "ask_user",
      answer: {
        fields: [{ name: "amount" }],
        call: { tool: "sodax_bridge_prepare", args: { ...rest, fromAddress: USER } },
      },
    });
    expect(out.nextAction).not.toHaveProperty("answer.call.args.amount");
  });

  it("names the chains a bridge can start from, worded for a bridge", async () => {
    const { out } = await call("sodax_bridge_prepare", {
      ...ARB_TO_BASE,
      fromChain: "bitcoin",
      fromToken: "native",
      fromAddress: USER,
    });
    expect(out.error.code).toBe("UNSUPPORTED_SOURCE");
    expect(out.error.message).toBe("Bridges from Bitcoin aren't supported here.");
    expect(out.nextStep).not.toMatch(/\bswap/);
  });

  it("refuses a build the Bridge API made for another recipient", async () => {
    fetchSpy.mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith("/allowance/check")) return Response.json({ valid: true });
      const { tx, relayData } = await actual.sdkBridge({
        srcChainKey: "0xa4b1.arbitrum",
        srcAddress: USER,
        srcToken: ARB_USDC,
        amount: 5_000_000n,
        dstChainKey: "0x2105.base",
        dstToken: BASE_USDC,
        recipient: `0x${"9".repeat(40)}`,
      });
      const { value, ...rest } = tx as { value: bigint };
      return Response.json({ tx: { ...rest, value: value.toString() }, relayData });
    });
    const { out } = await call("sodax_bridge_prepare", { ...ARB_TO_BASE, fromAddress: USER });
    expect(out.error.code).toBe("BRIDGE_MISMATCH");
    expect(out.terminal).toBe(true);
  });
});

describe("sodax_bridge_tokens", () => {
  it("lists each token that bridges, with the token it arrives as, reading nothing", async () => {
    const { out } = await call("sodax_bridge_tokens", { fromChain: "arbitrum", toChain: "base" });
    expect(out.status).toBe("ok");
    const pairs = out.pairs as { from: { symbol: string; address: string }; to: { symbol: string; address: string } }[];
    // tBTC is withdraw-only on Arbitrum: it arrives there, it doesn't leave.
    expect(pairs.filter(pair => pair.from.symbol === "tBTC")).toEqual([]);
    expect(pairs).toContainEqual({
      from: { symbol: "USDC", address: ARB_USDC },
      to: { symbol: "USDC", address: BASE_USDC },
    });
    expect(out).toMatchObject({
      terminal: false,
      // Several pairs bridge: the user names one of them and the amount, for a preview on these chains.
      nextAction: {
        type: "ask_user",
        answer: {
          fields: [{ name: "fromToken" }, { name: "toToken" }, { name: "amount" }],
          call: { tool: "sodax_bridge_preview", args: { fromChain: "0xa4b1.arbitrum", toChain: "0x2105.base" } },
        },
      },
    });
    expect(out.nextStep).toContain("USDC to USDC");
    expect(out.nextStep).toContain("sodax_bridge_preview");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(bridgeLimit).not.toHaveBeenCalled();
  });

  it("without toChain, offers the chains a bridge reaches, whose pairs come next", async () => {
    const { out } = await call("sodax_bridge_tokens", { fromChain: "arbitrum" });
    const reached = out.destinations as { chain: { key: string }; symbols: string[] }[];
    expect(reached).toContainEqual({
      chain: { key: "0x2105.base", name: "Base" },
      symbols: expect.arrayContaining(["USDC"]),
    });
    expect(reached.map(destination => destination.chain.key)).not.toContain("0xa4b1.arbitrum");
    expect(out).toMatchObject({
      terminal: false,
      nextAction: {
        type: "ask_user",
        options: expect.arrayContaining([
          {
            label: "Base",
            call: { tool: "sodax_bridge_tokens", args: { fromChain: "0xa4b1.arbitrum", toChain: "0x2105.base" } },
          },
        ]),
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("names the chains a bridge can start from", async () => {
    const { out } = await call("sodax_bridge_tokens", { fromChain: "bitcoin", toChain: "sonic" });
    expect(out.error).toMatchObject({ code: "UNSUPPORTED_SOURCE", field: "fromChain" });
  });
});

describe("sodax_bridge_preview", () => {
  it("shows what would arrive and the most the route takes, building and holding nothing", async () => {
    vi.mocked(bridgeLimit).mockResolvedValue({ amount: 2_500_000_000n, decimals: 6, type: "DEPOSIT_LIMIT" });
    const { out } = await call("sodax_bridge_preview", ARB_TO_BASE);
    expect(out).toMatchObject({
      status: "preview",
      from: { amount: "5", symbol: "USDC" },
      to: { amount: "5", symbol: "USDC" },
      maxAmount: "2500",
      prepareNeeds: ["fromAddress"],
      // No fee of the bridge's own: only the source chain's gas, which the wallet sets.
      networkFee: { paidIn: "ETH", estimated: false },
      partnerFee: { amount: "0", symbol: "USDC" },
      terminal: false,
      nextAction: {
        type: "ask_user",
        answer: {
          fields: [{ name: "fromAddress" }],
          // The catalog's own keys and addresses, never the caller's spelling.
          call: {
            tool: "sodax_bridge_prepare",
            args: {
              fromChain: "0xa4b1.arbitrum",
              fromToken: ARB_USDC,
              toChain: "0x2105.base",
              toToken: BASE_USDC,
              amount: "5",
            },
          },
        },
      },
    });
    expect(out.nextStep).toContain("The bridge charges no fee of its own; the wallet pays the gas on Arbitrum in ETH");
    // What preparing needs, said before anything is prepared: this server can't see the client's wallet tools.
    expect(out.nextStep).toContain("Preparing needs a wallet tool that can send transactions on Arbitrum");
    // A connection that takes no partner fee learns here that it could.
    expect(out.nextStep).toContain("This connection takes no partner fee");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("asks for the recipient too when a side isn't EVM", async () => {
    vi.mocked(bridgeLimit).mockResolvedValue({ amount: 10n ** 12n, decimals: 9, type: "DEPOSIT_LIMIT" });
    const { out } = await call("sodax_bridge_preview", {
      fromChain: "solana",
      fromToken: "native",
      toChain: "sonic",
      toToken: "SOL",
      amount: "0.01",
    });
    expect(out.prepareNeeds).toEqual(["fromAddress", "toAddress"]);
  });

  it("refuses an amount above the route's limit, as prepare does", async () => {
    vi.mocked(bridgeLimit).mockResolvedValue({ amount: 1_000_000n, decimals: 6, type: "DEPOSIT_LIMIT" });
    const { out } = await call("sodax_bridge_preview", ARB_TO_BASE);
    expect(out.error).toMatchObject({ code: "BRIDGE_REJECTED", reason: "above_limit", maxAmount: "1" });
  });
});

describe("the token tools, for a bridge", () => {
  it("name the bridge only on a connection with the bridge tools", async () => {
    for (const bridge of [false, true]) {
      const client = await mcpClient({ builder: false, swap: true, bridge, leverage: false, moneyMarket: false });
      const { tools } = await client.listTools();
      await client.close();
      const tokenTools = tools.filter(({ name }) => name === "sodax_resolve_token" || name === "sodax_get_balance");
      expect(tokenTools).toHaveLength(2);
      for (const { description, inputSchema } of tokenTools) {
        expect(description?.includes("bridge")).toBe(bridge);
        expect(inputSchema.properties?.for).toMatchObject({ enum: bridge ? ["swap", "bridge"] : ["swap"] });
      }
    }
  });

  it("find a token the swap list doesn't have", async () => {
    const { out } = await call("sodax_resolve_token", { chain: "base", query: "USDT", for: "bridge" });
    expect(out).toMatchObject({ status: "resolved", token: { symbol: "USDT" } });
    expect(out.nextStep).toContain("sodax_bridge_prepare");
  });

  it("read its balance", async () => {
    vi.mocked(walletBalance).mockResolvedValue(1_500_000n);
    const { out } = await call("sodax_get_balance", { chain: "base", address: USER, token: "USDT", for: "bridge" });
    expect(out).toMatchObject({ status: "ok", token: { symbol: "USDT", amount: "1.5" } });
  });

  it("read the gas balance on a chain whose native token can't be bridged, never listing it", async () => {
    vi.mocked(walletBalance).mockResolvedValue(2n * 10n ** 18n);
    const { out } = await call("sodax_get_balance", { chain: "icon", address: ICON_USER, for: "bridge" });
    expect(out).toMatchObject({ status: "ok", native: { symbol: "ICX", amount: "2" } });
    const listed = await call("sodax_resolve_token", { chain: "icon", query: "native", for: "bridge" });
    expect(listed.out).toMatchObject({ status: "not_found" });
  });

  it("look in the bridge's list by default when the swap tools aren't served", async () => {
    const { out } = await call("sodax_resolve_token", { chain: "base", query: "USDT" });
    expect(out).toMatchObject({ status: "resolved", token: { symbol: "USDT" } });
  });

  it("fail in a bridge's words, next to the swap tools too", async () => {
    // The swap lookup reads the swap catalog.
    fetchSpy.mockImplementation(catalogFetch());
    const client = await mcpClient({ builder: false, swap: true, bridge: true, leverage: false, moneyMarket: false });
    const lookup = (purpose: string) =>
      client.callTool({ name: "sodax_resolve_token", arguments: { chain: "nowhere", query: "USDC", for: purpose } });
    const forBridge = (await lookup("bridge")).structuredContent as ToolResult;
    const forSwap = (await lookup("swap")).structuredContent as ToolResult;
    await client.close();
    expect(forBridge.error).toMatchObject({
      code: "UNSUPPORTED_CHAIN",
      message: expect.stringContaining("bridge chain"),
    });
    expect(forSwap.error).toMatchObject({ code: "UNSUPPORTED_CHAIN", message: expect.stringContaining("swap chain") });
  });
});
