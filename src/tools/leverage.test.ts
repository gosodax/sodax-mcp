import { EvmSolverService, Sodax } from "@sodax/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SODAX_LEVERAGE_BASE_URL } from "../constants.js";
import { leverageRecords } from "../services/leverage/flow.js";
import { VAULTS } from "../services/leverage/vaults.js";
import { setFallbackRequestContext } from "../services/requestContext.js";
import { catalogFetch } from "../services/shared/__fixtures__/catalog.js";
import { clearSwapCatalogCache } from "../services/shared/intent/catalog.js";
import { HUB_RELAY_ID, decodeSendMessage } from "../services/shared/sourceTx.js";
import type { EvmStep } from "../services/shared/sources/types.js";
import { clearUsdBackoff } from "../services/shared/usd.js";
import { type IntentJson, blockNumber, buildMessage, hubBalances } from "../services/sodax.js";
import { clearCache } from "../services/sodaxApi.js";
import { getSolverOracle } from "../services/solver.js";
import { mcpClient } from "./__fixtures__/swapClient.js";

vi.mock("../services/sodax.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/sodax.js")>();
  return {
    ...actual,
    userHubWallet: vi.fn(async () => HUB_WALLET),
    blockNumber: vi.fn(async () => 1n),
    hubBalances: vi.fn(async (owners: string[], tokens: string[]) => owners.map(() => tokens.map(() => 0n))),
    buildMessage: vi.fn(actual.buildMessage),
  };
});

// No oracle: no USD values, so no market check.
vi.mock("../services/solver.js", () => ({
  getSolverOracle: vi.fn(async () => Promise.reject(new Error("no oracle"))),
}));

const sdk = await vi.importActual<typeof import("../services/sodax.js")>("../services/sodax.js");
await sdk.initSodax();

const USER = "0x1234567890123456789012345678901234567890";
const HUB_WALLET = `0x${"c".repeat(40)}`;
const ARB_USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const ZERO = `0x${"0".repeat(40)}`;
const DEADLINE = "1793001289";
const NOW = (Number(DEADLINE) - 900) * 1000;
const [VAULT] = VAULTS;
const SHARES = 2n * 10n ** 18n;

const builder = new Sodax();

/** The intent the SDK builds for these params, with its numbers as the API's strings. */
function sdkIntent(params: Record<string, unknown>, fee?: { address: `0x${string}`; percentage: number }) {
  const [, intent] = EvmSolverService.constructCreateIntentData(
    { allowPartialFill: false, solver: ZERO, data: "0x", ...params } as unknown as Parameters<
      typeof EvmSolverService.constructCreateIntentData
    >[0],
    HUB_WALLET as `0x${string}`,
    builder.config,
    fee,
  );
  return Object.fromEntries(
    Object.entries(intent).map(([key, value]) => [key, typeof value === "bigint" ? String(value) : value]),
  ) as unknown as IntentJson;
}

interface Stub {
  quotedAmount?: string;
  /** Overrides on what the stub builds, to play an upstream that builds the wrong thing. */
  intent?: Partial<IntentJson>;
  withdrawTx?: Partial<{ to: string; data: string; value: string }>;
}

/** Serves the catalog and the leverage-yield API, building as the live one does with the SDK. */
function stubLeverage(stub: Stub = {}) {
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  const serveCatalog = catalogFetch();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.startsWith(`${SODAX_LEVERAGE_BASE_URL}/`)) return serveCatalog(input, init);
    const path = url.slice(SODAX_LEVERAGE_BASE_URL.length);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, body });
    if (path.startsWith("/apr/effective?")) {
      return Response.json({
        supplyAprRay: "30000000000000000000000000",
        borrowAprRay: "25000000000000000000000000",
        targetLtvBps: "6670",
        leverageMultiplierWad: "3000000000000000000",
        effectiveNetAprRay: "42000000000000000000000000",
        lsdApr: { aprRay: "30000000000000000000000000", label: "ether.fi", stale: false },
      });
    }
    if (path.startsWith("/total-assets?")) return Response.json({ totalAssets: String(120n * 10n ** 18n) });
    if (path.startsWith("/preview/redeem?")) return Response.json({ assets: new URL(url).searchParams.get("shares") });
    if (path.startsWith("/preview/withdraw?"))
      return Response.json({ shares: new URL(url).searchParams.get("assets") });
    if (path === "/quote/deposit") return Response.json({ quotedAmount: stub.quotedAmount ?? "1500000000000000" });
    if (path === "/quote/withdraw") return Response.json({ quotedAmount: stub.quotedAmount ?? "4900000" });
    if (path.startsWith("/deadline?")) return Response.json({ deadline: DEADLINE });
    if (path === "/allowance/check") return Response.json({ valid: true });
    if (path === "/intents/deposit") {
      const intent = {
        ...sdkIntent(
          {
            srcChainKey: body.srcChainKey,
            srcAddress: body.srcAddress,
            inputToken: body.inputToken,
            inputAmount: BigInt(body.inputAmount),
            minOutputAmount: BigInt(body.minOutputAmount),
            deadline: BigInt(body.deadline),
            dstChainKey: "sonic",
            dstAddress: HUB_WALLET,
            outputToken: body.vault,
          },
          body.partnerFee,
        ),
        ...stub.intent,
      };
      const signed = await sdk.rebuildSwapTx({
        srcChainKey: body.srcChainKey,
        srcAddress: body.srcAddress,
        token: body.inputToken,
        amount: BigInt(body.inputAmount),
        intent,
      });
      if (!signed) throw new Error("the stub's intent didn't encode");
      const tx = { from: body.srcAddress, to: signed.to, value: String(signed.value), data: signed.data };
      const payload = sdk.createIntentPayload(intent, false);
      return Response.json({ tx, intent, relayData: { address: HUB_WALLET, payload } });
    }
    if (path === "/intents/withdraw") {
      const intent = {
        ...sdkIntent({
          srcChainKey: "sonic",
          srcAddress: HUB_WALLET,
          inputToken: body.vault,
          inputAmount: BigInt(body.inputAmount),
          minOutputAmount: BigInt(body.minOutputAmount),
          deadline: BigInt(body.deadline),
          dstChainKey: body.dstChainKey,
          dstAddress: body.recipient,
          outputToken: body.outputToken,
        }),
        ...stub.intent,
      };
      const payload = sdk.createIntentPayload(intent, false);
      if (!payload) throw new Error("the stub's intent didn't encode");
      const raw = (await sdk.buildMessage({
        srcChainKey: body.srcChainKey,
        sender: body.srcAddress,
        hubWallet: HUB_WALLET,
        payload,
      })) as { from: string; to: string; value: bigint; data: string };
      const tx = { from: raw.from, to: raw.to, value: String(raw.value), data: raw.data, ...stub.withdrawTx };
      return Response.json({ tx, intent, relayData: { address: HUB_WALLET, payload } });
    }
    throw new Error(`unexpected leverage-yield API call ${path}`);
  });
  return calls;
}

/** Calls a leverage tool on a fresh leverage-only connection, checking its result against the output schema. */
async function call(name: string, args: Record<string, unknown>) {
  const client = await mcpClient({ builder: false, swap: false, bridge: false, leverage: true, moneyMarket: false });
  await client.listTools();
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  return result.structuredContent as Record<string, unknown> & {
    status: string;
    nextStep: string;
    nextAction: Record<string, unknown>;
    error?: { code: string } & Record<string, unknown>;
  };
}

const holding = (shares: bigint) =>
  vi.mocked(hubBalances).mockImplementation(async (owners, tokens) => owners.map(() => tokens.map(() => shares)));

const DEPOSIT = { vault: VAULT.name, fromChain: "0xa4b1.arbitrum", fromToken: ARB_USDC, amount: "5" };
const WITHDRAW = {
  vault: VAULT.name,
  fromChain: "0xa4b1.arbitrum",
  fromAddress: USER,
  amount: "1",
  toChain: "0xa86a.avax",
  toToken: "USDC",
};

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  clearUsdBackoff();
  clearSwapCatalogCache();
  clearCache();
  await leverageRecords.clear();
  holding(0n);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setFallbackRequestContext({});
});

describe("sodax_leverage_vaults and sodax_leverage_position", () => {
  it("lists every vault with its net yield in percent", async () => {
    stubLeverage();
    const out = await call("sodax_leverage_vaults", {});
    expect(out.vaults).toHaveLength(VAULTS.length);
    expect((out.vaults as { netAprPercent: number }[])[0].netAprPercent).toBeCloseTo(4.2);
    // The SDK's multiplier (3) is debt ÷ equity: the vault holds 4 of the asset for each 1 deposited.
    expect((out.vaults as { exposure: number }[])[0].exposure).toBe(4);
    expect(out.nextAction).toEqual({ type: "done" });
  });

  it("reads the shares held through one chain, at what they redeem for now", async () => {
    stubLeverage();
    holding(SHARES);
    const out = await call("sodax_leverage_position", { address: USER, chain: "0xa4b1.arbitrum" });
    expect(out.rows).toEqual(
      VAULTS.map(vault => expect.objectContaining({ vault: vault.name, shares: "2", chain: expect.anything() })),
    );
  });

  it("refuses a 64-hex address before any read, as it may be a private key", async () => {
    const out = await call("sodax_leverage_position", { address: `0x${"ab".repeat(32)}`, chain: "0xa4b1.arbitrum" });
    expect(out.error?.code).toBe("SECRET_REJECTED");
    expect(vi.mocked(hubBalances)).not.toHaveBeenCalled();
  });

  it("refuses a chain no vault deposit starts from, before any read", async () => {
    stubLeverage();
    const out = await call("sodax_leverage_position", { address: USER, chain: "sui" });
    expect(out.error?.code).toBe("UNSUPPORTED_SOURCE");
    expect(vi.mocked(hubBalances)).not.toHaveBeenCalled();
  });

  it("says where shares sit when an address holds none", async () => {
    stubLeverage();
    const out = await call("sodax_leverage_position", { address: USER, chain: "0xa4b1.arbitrum" });
    expect(out.rows).toEqual([]);
    expect(out.nextStep).toContain("Shares never show in a wallet");
  });
});

describe("a vault deposit", () => {
  it("prices without an address and builds nothing", async () => {
    const calls = stubLeverage();
    const out = await call("sodax_leverage_quote", { action: "deposit", ...DEPOSIT });
    expect(out).toMatchObject({
      status: "price",
      operation: "deposit",
      prepareNeeds: ["fromAddress"],
      to: { symbol: VAULT.name, expectedAmount: "0.0015" },
    });
    expect(calls.map(({ path }) => path)).not.toContain("/intents/deposit");
    expect(out.nextStep).toContain("The vault's net yield is 4.20% a year now.");
  });

  it("prepares the deposit the SDK builds, the shares going to the user's hub wallet", async () => {
    stubLeverage();
    const out = await call("sodax_leverage_deposit_prepare", { ...DEPOSIT, fromAddress: USER });
    expect(out).toMatchObject({ status: "ready", operation: "deposit", toAddress: HUB_WALLET });
    const steps = out.steps as EvmStep[];
    expect(steps.map(step => step.kind)).toEqual(["deposit"]);
    expect(out.nextAction).toMatchObject({
      type: "wallet_send",
      confirm: { kind: "leverage", operation: "deposit", vault: VAULT.name, recipient: HUB_WALLET },
      afterSend: { tool: "sodax_leverage_submit_and_track", needs: "txHash" },
    });
    const record = await leverageRecords.get(out.quoteId as string);
    expect(record).toMatchObject({ operation: "deposit", vault: VAULT.address, srcAddress: USER });
  });

  it.each([
    ["the output token", { outputToken: ZERO }],
    ["the recipient", { dstAddress: USER }],
    ["the deadline", { deadline: String(Number(DEADLINE) + 1) }],
  ])("refuses a build whose intent changes %s", async (_what, intent) => {
    stubLeverage({ intent });
    const out = await call("sodax_leverage_deposit_prepare", { ...DEPOSIT, fromAddress: USER });
    expect(out.error?.code).toBe("SWAP_MISMATCH");
    expect(await leverageRecords.keptNow()).toBe(0);
  });

  it("fails before any step when the source chain can't be read", async () => {
    stubLeverage();
    vi.mocked(blockNumber).mockRejectedValueOnce(new Error("rpc down"));
    const out = await call("sodax_leverage_deposit_prepare", { ...DEPOSIT, fromAddress: USER });
    expect(out.error?.code).toBe("CHAIN_UNAVAILABLE");
    expect(await leverageRecords.keptNow()).toBe(0);
  });
});

describe("a vault withdraw", () => {
  it("refuses a chain that holds no shares, and names where they are", async () => {
    stubLeverage();
    vi.mocked(hubBalances).mockImplementation(async (owners, tokens) =>
      owners.map((_, i) => tokens.map(() => (owners.length > 1 && i === 1 ? SHARES : 0n))),
    );
    const out = await call("sodax_leverage_withdraw_prepare", WITHDRAW);
    expect(out.error?.code).toBe("NO_SHARES");
    expect(out.nextAction.type).toBe("ask_user");
  });

  it("reads the shares before asking for a recipient", async () => {
    stubLeverage();
    const out = await call("sodax_leverage_withdraw_prepare", { ...WITHDRAW, toChain: "sui", toToken: "SUI" });
    expect(out.error?.code).toBe("NO_SHARES");
  });

  it("refuses more shares than are held, offering every one", async () => {
    stubLeverage();
    holding(SHARES);
    const out = await call("sodax_leverage_withdraw_prepare", { ...WITHDRAW, amount: "3" });
    expect(out.error).toMatchObject({ code: "INVALID_AMOUNT", held: "2" });
    expect(out.nextAction).toMatchObject({ type: "ask_user", options: [{ call: { args: { amount: "max" } } }] });
  });

  it("prices every share held, in USDC on Avalanche", async () => {
    stubLeverage();
    holding(SHARES);
    const out = await call("sodax_leverage_quote", { action: "withdraw", ...WITHDRAW, amount: "max" });
    expect(out).toMatchObject({ status: "price", from: { amount: "2" }, to: { expectedAmount: "4.9" } });
  });

  it("ends when every share held quotes to nothing and is worth less than the usual least", async () => {
    // At $0.005 a share, the 2 held are worth $0.01: a suggested $1.5 would be more than held, and "max" quotes 0 again.
    vi.mocked(getSolverOracle).mockResolvedValue([
      {
        address: VAULT.address,
        chainId: String(HUB_RELAY_ID),
        symbol: VAULT.name,
        priceUsd: 0.005,
        decimals: 18,
        updatedAt: NOW,
      },
    ]);
    stubLeverage({ quotedAmount: "0" });
    holding(SHARES);
    const out = await call("sodax_leverage_quote", { action: "withdraw", ...WITHDRAW, amount: "max" });
    expect(out.error).toMatchObject({ code: "AMOUNT_TOO_LOW", held: "2" });
    expect(out.error?.suggestedAmount).toBeUndefined();
  });

  it("prepares one message to the hub wallet that carries the checked intent", async () => {
    stubLeverage();
    holding(SHARES);
    const out = await call("sodax_leverage_withdraw_prepare", WITHDRAW);
    expect(out).toMatchObject({ status: "ready", operation: "withdraw", toAddress: USER });
    const [step, ...rest] = out.steps as EvmStep[];
    expect(rest).toEqual([]);
    expect(step).toMatchObject({ kind: "withdraw", chainId: 42161, tx: { from: USER, value: "0x0" } });
    const record = await leverageRecords.get(out.quoteId as string);
    if (!record || record === "key_mismatch") throw new Error("no record");
    const message = decodeSendMessage(step.tx.data);
    expect(message?.payload.toLowerCase()).toBe(record.relayData.payload.toLowerCase());
    expect(record).toMatchObject({ operation: "withdraw", srcChainKey: "0xa4b1.arbitrum", srcAddress: USER });
    expect(out.nextStep).toContain("no token leaves the wallet");
  });

  it.each([
    ["sends it elsewhere", { to: USER }],
    ["carries other data", { data: "0x" }],
  ])("refuses an API transaction that %s", async (_what, withdrawTx) => {
    stubLeverage({ withdrawTx });
    holding(SHARES);
    const out = await call("sodax_leverage_withdraw_prepare", WITHDRAW);
    expect(out.error?.code).toBe("SWAP_MISMATCH");
  });

  it("refuses an intent that pays someone else", async () => {
    stubLeverage({ intent: { dstAddress: `0x${"9".repeat(40)}` } });
    holding(SHARES);
    const out = await call("sodax_leverage_withdraw_prepare", WITHDRAW);
    expect(out.error?.code).toBe("SWAP_MISMATCH");
    expect(vi.mocked(buildMessage)).not.toHaveBeenCalled();
  });
});
