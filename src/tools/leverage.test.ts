import { EvmSolverService, Sodax } from "@sodax/sdk";
import { spokeChainConfig } from "@sodax/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SODAX_LEVERAGE_BASE_URL } from "../constants.js";
import { leverageRecords } from "../services/leverage/flow.js";
import { VAULTS, clearVaultFacts } from "../services/leverage/vaults.js";
import { setFallbackRequestContext } from "../services/requestContext.js";
import { catalogFetch } from "../services/shared/__fixtures__/catalog.js";
import { ActionError } from "../services/shared/errors.js";
import { clearSubmitMemo } from "../services/shared/follow.js";
import { clearSwapCatalogCache } from "../services/shared/intent/catalog.js";
import { deadlineMs } from "../services/shared/intent/state.js";
import { checkSent } from "../services/shared/sentTx.js";
import { HUB_RELAY_ID, decodeSendMessage } from "../services/shared/sourceTx.js";
import type { EvmStep } from "../services/shared/sources/types.js";
import { clearUsdBackoff } from "../services/shared/usd.js";
import {
  type IntentJson,
  blockNumber,
  buildMessage,
  hubBalances,
  isHubWallet,
  userHubWallet,
} from "../services/sodax.js";
import { clearCache } from "../services/sodaxApi.js";
import { getSolverOracle } from "../services/solver.js";
import { trackWait } from "../services/trackWait.js";
import { mcpClient } from "./__fixtures__/swapClient.js";

vi.mock("../services/sodax.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/sodax.js")>();
  return {
    ...actual,
    userHubWallet: vi.fn(async () => HUB_WALLET),
    isHubWallet: vi.fn(async () => false),
    blockNumber: vi.fn(async () => 1n),
    hubBalances: vi.fn(async (owners: string[], tokens: string[]) => owners.map(() => tokens.map(() => 0n))),
    buildMessage: vi.fn(actual.buildMessage),
  };
});

// The sent transaction isn't read on its chain here: it is the record's own.
vi.mock("../services/shared/sentTx.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../services/shared/sentTx.js")>()),
  checkSent: vi.fn(async () => "ok"),
}));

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
const [VAULT, OTHER_VAULT] = VAULTS;
const SHARES = 2n * 10n ** 18n;
const TX = `0x${"a".repeat(64)}`;
const TRACK_WAIT_MS = trackWait.maxMs;
const DOWN = () => new Response("down", { status: 503 });
// The solver's answer for a token with no path and for an amount too large alike.
const NO_PATH = { message: "getDepositQuote failed: No path was found between 0x… and 0x…", code: -4 };
const LEVERAGE_ONLY = { builder: false, swap: false, bridge: false, leverage: true, moneyMarket: false };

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
  withdrawTx?: Partial<{ from: string; to: string; data: string; value: string }>;
  /** A partner fee the API puts on a withdraw itself, as an SDK default fee would. */
  withdrawFee?: { address: `0x${string}`; percentage: number };
  /** Answers a call in place of the stub: `undefined` leaves it to the stub. */
  respond?: (path: string) => Response | undefined;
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
    const answer = stub.respond?.(path);
    if (answer) return answer;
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
    // Two of the asset a share, so an amount in the asset isn't the same number in shares.
    if (path.startsWith("/preview/withdraw?"))
      return Response.json({ shares: String(BigInt(new URL(url).searchParams.get("assets") ?? "0") / 2n) });
    if (path.startsWith("/submit-tx/status?")) return Response.json({ message: "not found" }, { status: 404 });
    if (path === "/submit-tx") return Response.json({ success: true, data: { status: "inserted" } });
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
        ...sdkIntent(
          {
            srcChainKey: "sonic",
            srcAddress: HUB_WALLET,
            inputToken: body.vault,
            inputAmount: BigInt(body.inputAmount),
            minOutputAmount: BigInt(body.minOutputAmount),
            deadline: BigInt(body.deadline),
            dstChainKey: body.dstChainKey,
            dstAddress: body.recipient,
            outputToken: body.outputToken,
          },
          stub.withdrawFee,
        ),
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

type Out = Record<string, unknown> & {
  status: string;
  nextStep: string;
  nextAction: Record<string, unknown>;
  error?: { code: string } & Record<string, unknown>;
};

/** Calls a tool on a fresh connection (leverage-only unless told), checking its result against the output schema. */
async function callOn(toolsets: typeof LEVERAGE_ONLY, name: string, args: Record<string, unknown>) {
  const client = await mcpClient(toolsets);
  const { tools } = await client.listTools();
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  // An SDK refusal of the arguments has no structuredContent, only this text.
  const text = (result.content as { text?: string }[]).map(part => part.text ?? "").join("\n");
  return { out: result.structuredContent as Out, text, tools };
}

const call = async (name: string, args: Record<string, unknown>) => (await callOn(LEVERAGE_ONLY, name, args)).out;

const holding = (shares: bigint) =>
  vi.mocked(hubBalances).mockImplementation(async (owners, tokens) => owners.map(() => tokens.map(() => shares)));

/** The oracle's USD price of each hub asset named; any other has none. */
const priced = (...prices: [address: string, priceUsd: number][]) =>
  vi.mocked(getSolverOracle).mockResolvedValue(
    prices.map(([address, priceUsd]) => ({
      address,
      chainId: String(HUB_RELAY_ID),
      symbol: "any",
      priceUsd,
      decimals: 18,
      updatedAt: NOW,
    })),
  );

/** The leverage store refusing every prepare, as a full one does. */
const storeFull = () =>
  vi
    .spyOn(leverageRecords, "checkRoom")
    .mockRejectedValue(new ActionError("RATE_LIMITED", "full", { details: { retryAfterSec: 300, reason: "store" } }));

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
  clearVaultFacts();
  clearSubmitMemo();
  await leverageRecords.clear();
  holding(0n);
  vi.mocked(getSolverOracle).mockRejectedValue(new Error("no oracle"));
  vi.mocked(checkSent).mockResolvedValue("ok");
  // One read per track call: nothing here moves on while it waits.
  trackWait.maxMs = 0;
});

afterEach(() => {
  trackWait.maxMs = TRACK_WAIT_MS;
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
    expect(out).not.toHaveProperty("unread");
  });

  it("lists the vaults that read, and names the one that didn't", async () => {
    stubLeverage({
      respond: path => (path.startsWith("/apr/effective?") && path.includes(OTHER_VAULT.address) ? DOWN() : undefined),
    });
    const out = await call("sodax_leverage_vaults", {});
    expect((out.vaults as { name: string }[]).map(({ name }) => name)).toEqual(
      VAULTS.filter(vault => vault !== OTHER_VAULT).map(({ name }) => name),
    );
    expect(out.unread).toEqual([OTHER_VAULT.name]);
    expect(out.nextStep).toContain(`${OTHER_VAULT.name} couldn't be read right now`);
    expect(out.nextAction).toEqual({ type: "done" });
  });

  it("fails as the read did when no vault reads", async () => {
    stubLeverage({ respond: path => (path.startsWith("/apr/effective?") ? DOWN() : undefined) });
    const out = await call("sodax_leverage_vaults", {});
    expect(out.error?.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(out).not.toHaveProperty("vaults");
  });

  it("leaves out a holding worth less than a cent, judged before it is rounded to one", async () => {
    // The 2 shares redeem for 2 of the asset: $0.007 at $0.0035, which rounds to a cent.
    stubLeverage();
    holding(SHARES);
    priced([VAULT.asset.address, 0.0035]);
    const out = await call("sodax_leverage_position", { address: USER, chain: "0xa4b1.arbitrum" });
    expect((out.rows as { vault: string }[]).map(row => row.vault)).toEqual(VAULTS.slice(1).map(({ name }) => name));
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
    stubLeverage();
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

  it("shows a holding whose asset the oracle prices at zero, with no USD value, rather than hiding it", async () => {
    stubLeverage();
    holding(SHARES);
    priced([VAULT.asset.address, 0]);
    const out = await call("sodax_leverage_position", { address: USER, chain: "0xa4b1.arbitrum" });
    expect(out.rows).toEqual(expect.arrayContaining([expect.objectContaining({ vault: VAULT.name, usd: null })]));
  });

  it("says where shares sit when an address holds none", async () => {
    stubLeverage();
    const out = await call("sodax_leverage_position", { address: USER, chain: "0xa4b1.arbitrum" });
    expect(out.rows).toEqual([]);
    expect(out.nextStep).toContain("Shares never show in a wallet");
  });
});

describe("the token tools beside the swap tools", () => {
  it.each([
    ["swap and leverage", { ...LEVERAGE_ONLY, swap: true }, "The swap and leverage tools", "a swap or a vault swap"],
    [
      "every keyed toolset",
      { ...LEVERAGE_ONLY, swap: true, bridge: true },
      "The swap, bridge and leverage tools",
      "a swap, a bridge or a vault swap",
    ],
  ])("name every toolset a connection serving %s has", async (_name, toolsets, named, sent) => {
    stubLeverage();
    const { tools } = await callOn(toolsets, "sodax_resolve_token", { chain: "0xa4b1.arbitrum", query: "USDC" });
    const tokenTools = tools.filter(tool => ["sodax_resolve_token", "sodax_get_balance"].includes(tool.name));
    for (const tool of tokenTools) expect(tool.description).toContain(named);
    expect(tokenTools.find(tool => tool.name === "sodax_get_balance")?.description).toContain(`after sending ${sent},`);
  });
});

describe("the token tools on a connection without swap tools", () => {
  it.each([
    ["leverage only", LEVERAGE_ONLY, "The leverage tools"],
    ["the bridge and leverage", { ...LEVERAGE_ONLY, bridge: true }, "The leverage and bridge tools"],
  ])("name the tools a connection serving %s has", async (_name, toolsets, named) => {
    stubLeverage();
    const { out, tools } = await callOn(toolsets, "sodax_resolve_token", { chain: "0xa4b1.arbitrum", query: "USDC" });
    expect(out.nextStep).toContain("(sodax_leverage_quote if there was none)");
    const tokenTools = tools.filter(tool => ["sodax_resolve_token", "sodax_get_balance"].includes(tool.name));
    expect(tokenTools).toHaveLength(2);
    for (const tool of tokenTools) {
      expect(tool.description).toContain(named);
      expect(JSON.stringify(tool.inputSchema)).toContain("the list the leverage tools take tokens from");
    }
    expect(JSON.stringify([tokenTools, out])).not.toMatch(
      /sodax_swap_|the swap (and bridge )?tools|a swap or a bridge/i,
    );
  });
});

describe("a vault deposit", () => {
  it("refuses a chain no swap starts from in a vault's words, offering only the chains deposits start from", async () => {
    stubLeverage();
    const quote = { ...DEPOSIT, action: "deposit", fromChain: "0x1.icon", fromToken: "wICX" };
    const out = await call("sodax_leverage_quote", quote);
    expect(out.error).toMatchObject({ code: "UNSUPPORTED_SOURCE", message: expect.stringContaining("vault deposit") });
    const picks = (out.nextAction as { options: { call: { args: { fromChain: string } } }[] }).options;
    expect(picks.length).toBeGreaterThan(0);
    // Only chains whose family the table turns on: no Sui, though a swap can start there.
    expect(picks.map(pick => pick.call.args.fromChain)).not.toContain("sui");
  });

  it("refuses a withdraw from a chain no swap starts from in a vault's words, offering no other", async () => {
    stubLeverage();
    holding(SHARES);
    const out = await call("sodax_leverage_quote", { action: "withdraw", ...WITHDRAW, fromChain: "0x1.icon" });
    expect(out.error).toMatchObject({ code: "UNSUPPORTED_SOURCE", message: expect.stringContaining("vault withdraw") });
    expect(out.nextAction).toEqual({ type: "done" });
  });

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

  it.each([
    ["the shares", 1, 0, { usdValue: "5.00", usdOut: null }],
    ["the token sent", 0, 1, { usdValue: null, usdOut: "0.00" }],
  ])("quotes a deposit whose %s the oracle prices at zero, as having no USD price", async (_side, usdc, share, usd) => {
    stubLeverage();
    priced(["0xdb7bda65c3a1c51d64dc4444e418684677334109", usdc], [VAULT.address, share]);
    const out = await call("sodax_leverage_quote", { action: "deposit", ...DEPOSIT });
    expect(out).toMatchObject({ status: "price", ...usd });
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

  it("asks for the token a deposit quote lacks, as a token not named", async () => {
    stubLeverage();
    const out = await call("sodax_leverage_quote", {
      action: "deposit",
      vault: VAULT.name,
      fromChain: DEPOSIT.fromChain,
      amount: "5",
    });
    expect(out.error).toMatchObject({ code: "UNKNOWN_TOKEN", missing: ["fromToken"] });
    expect(out.nextAction).toMatchObject({ type: "ask_user", answer: { fields: [{ name: "fromToken" }] } });
  });

  // Live, SODA on Base finds no path into any vault at $1 as at $100, while $10,000 of USDC finds one into a vault
  // holding $2,200: the token sent may be the cause, never the vault's size.
  it.each([
    ["quote", "sodax_leverage_quote", "/quote/deposit", { action: "deposit", ...DEPOSIT }],
    ["build", "sodax_leverage_deposit_prepare", "/intents/deposit", { ...DEPOSIT, fromAddress: USER }],
  ])("offers another token to send when a deposit's %s finds no route", async (_, tool, route, args) => {
    stubLeverage({
      respond: path => (path === route ? Response.json(NO_PATH, { status: 422 }) : undefined),
    });
    const out = await call(tool, args);
    expect(out.error).toMatchObject({ code: "SWAP_REJECTED", reason: "no_route" });
    expect(out.nextAction).toMatchObject({
      type: "ask_user",
      answer: { fields: [{ name: "amount" }, { name: "fromToken", optional: true }] },
    });
  });

  // Only an ask that offers another toToken becomes one for another fromToken; the plain ask for an amount stays.
  it("keeps the plain ask for an amount when a deposit quote is too small, offering no other token", async () => {
    stubLeverage({
      respond: path =>
        path === "/quote/deposit"
          ? Response.json({ message: "Input amount too low", code: -23 }, { status: 422 })
          : undefined,
    });
    const out = await call("sodax_leverage_quote", { action: "deposit", ...DEPOSIT });
    expect(out.error?.code).toBe("AMOUNT_TOO_LOW");
    expect(out.nextAction).toMatchObject({ type: "ask_user", answer: { fields: [{ name: "amount" }] } });
    expect(out.nextAction).not.toHaveProperty("answer.fields.1");
  });

  it("refuses to prepare a deposit while the store is full, before any quote, but still prices", async () => {
    const calls = stubLeverage();
    storeFull();
    const out = await call("sodax_leverage_deposit_prepare", { ...DEPOSIT, fromAddress: USER });
    expect(out.error).toMatchObject({ code: "RATE_LIMITED", reason: "store" });
    expect(calls.map(({ path }) => path)).not.toContain("/quote/deposit");
    expect((await call("sodax_leverage_quote", { action: "deposit", ...DEPOSIT, fromAddress: USER })).status).toBe(
      "price",
    );
  });

  // Shares too: an amount named in shares is never read as that many tokens.
  it.each(["usd", "shares"])("refuses a deposit counted in %s rather than pricing that many tokens", async unit => {
    const calls = stubLeverage();
    const out = await call("sodax_leverage_quote", { action: "deposit", ...DEPOSIT, amount: "500", unit });
    expect(out.error).toMatchObject({ code: "INVALID_AMOUNT", field: "unit" });
    expect(calls.map(({ path }) => path)).not.toContain("/quote/deposit");
    // The one pick is the same call without the unit, once the user says the amount is in the token.
    expect(out.nextAction.type).toBe("ask_user");
    const [option] = out.nextAction.options as { call: { args: Record<string, unknown> } }[];
    expect(option.call.args).toMatchObject({ action: "deposit", amount: "500" });
    expect(option.call.args).not.toHaveProperty("unit");
  });

  it("words a build the wallet can't make as a vault swap's, and reads its balance", async () => {
    stubLeverage({
      respond: path =>
        path === "/intents/deposit"
          ? Response.json({ message: "createIntent failed", code: "INTENT_CREATION_FAILED" }, { status: 422 })
          : undefined,
    });
    const out = await call("sodax_leverage_deposit_prepare", { ...DEPOSIT, fromAddress: USER });
    expect(out.error).toMatchObject({
      code: "SWAP_REJECTED",
      message: "The swap service couldn't build this vault swap from that wallet.",
    });
    expect(out.nextAction).toMatchObject({ type: "call_tool", tool: "sodax_get_balance" });
  });

  it("words a deadline too short to send by as a vault swap's", async () => {
    stubLeverage({
      respond: path =>
        path.startsWith("/deadline?") ? Response.json({ deadline: String(NOW / 1000 + 60) }) : undefined,
    });
    const out = await call("sodax_leverage_deposit_prepare", { ...DEPOSIT, fromAddress: USER, deadlineMinutes: 5 });
    expect(out.error).toMatchObject({
      code: "DEADLINE_TOO_SHORT",
      message: "That deadline leaves too little time to send the vault swap.",
    });
  });

  it("submits a sent deposit to the leverage-yield API when first tracked", async () => {
    const calls = stubLeverage();
    const { quoteId } = await call("sodax_leverage_deposit_prepare", { ...DEPOSIT, fromAddress: USER });
    const out = await call("sodax_leverage_submit_and_track", { txHash: TX, quoteId });
    expect(out).toMatchObject({ status: "pending", reason: "queued", operation: "deposit", terminal: false });
    expect(calls.find(({ path }) => path === "/submit-tx")?.body).toMatchObject({
      txHash: TX,
      srcChainKey: "0xa4b1.arbitrum",
      walletAddress: USER,
      operation: "deposit",
    });
    expect(out.nextAction).toMatchObject({
      type: "call_tool",
      tool: "sodax_leverage_submit_and_track",
      args: { txHash: TX, quoteId },
    });
  });

  it("waits out a 60-minute deadline past the retry bound, then sends the agent to track the refund", async () => {
    const deadline = NOW + 60 * 60_000;
    const calls = stubLeverage({
      respond: path => {
        if (path.startsWith("/deadline?")) return Response.json({ deadline: String(deadline / 1000) });
        return path === "/intents/submit" ? Response.json({ result: { success: false } }) : undefined;
      },
    });
    const prepared = { ...DEPOSIT, fromAddress: USER, deadlineMinutes: 60 };
    const { quoteId } = await call("sodax_leverage_deposit_prepare", prepared);
    const record = await leverageRecords.get(quoteId as string);
    if (!record || record === "key_mismatch") throw new Error("no record");
    expect(deadlineMs(record)).toBe(deadline);
    const args = { txHash: TX, quoteId, cancelTxHash: `0x${"b".repeat(64)}` };
    const refused = (afterSec: number) => ({
      error: { code: "UPSTREAM_UNAVAILABLE" },
      terminal: false,
      nextAction: { type: "call_tool", tool: "sodax_leverage_cancel", args, afterSec },
    });
    expect(await call("sodax_leverage_cancel", args)).toMatchObject(refused(3600));
    expect(calls.some(({ path }) => path === "/intents/submit")).toBe(true);
    // Called again early, it is still told to wait for the deadline.
    vi.setSystemTime(NOW + 20 * 60_000);
    expect(await call("sodax_leverage_cancel", args)).toMatchObject(refused(2400));
    vi.setSystemTime(Date.now() + 2400 * 1000);
    expect(await call("sodax_leverage_cancel", args)).toMatchObject({
      status: "not_cancellable",
      reason: "too_late",
      terminal: false,
      nextAction: { type: "call_tool", tool: "sodax_leverage_submit_and_track", args: { txHash: TX, quoteId } },
    });
  });

  it("points a transaction hash passed as quoteId to the leverage track tool", async () => {
    const { text } = await callOn(LEVERAGE_ONLY, "sodax_leverage_submit_and_track", { txHash: TX, quoteId: TX });
    expect(text).toContain("That's a 64-hex value, not a quoteId.");
    expect(text).toContain("it goes to sodax_leverage_submit_and_track");
    expect(text).not.toContain("sodax_swap_");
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

  it("asks for both addresses at once when a withdraw prepare names neither, reading no shares", async () => {
    stubLeverage();
    const { fromAddress: _, ...anonymous } = WITHDRAW;
    const out = await call("sodax_leverage_withdraw_prepare", { ...anonymous, toChain: "sui", toToken: "SUI" });
    expect(out.error).toMatchObject({ code: "INVALID_ADDRESS", missing: ["fromAddress", "toAddress"] });
    expect(vi.mocked(hubBalances)).not.toHaveBeenCalled();
  });

  it('needs fromAddress to price "max", reading no shares', async () => {
    stubLeverage();
    const { fromAddress: _, ...anonymous } = WITHDRAW;
    const out = await call("sodax_leverage_quote", { action: "withdraw", ...anonymous, amount: "max" });
    expect(out.error).toMatchObject({ code: "INVALID_ADDRESS", field: "fromAddress" });
    expect(out.nextAction).toMatchObject({ type: "ask_user", answer: { fields: [{ name: "fromAddress" }] } });
    expect(vi.mocked(hubBalances)).not.toHaveBeenCalled();
  });

  it("answers that no shares are held before an amount it can't count", async () => {
    stubLeverage();
    const out = await call("sodax_leverage_quote", { action: "withdraw", ...WITHDRAW, amount: "500", unit: "usd" });
    expect(out.error?.code).toBe("NO_SHARES");
  });

  it("prices a withdraw without an address, reading no shares and naming what preparing needs", async () => {
    stubLeverage();
    const { fromAddress: _, ...anonymous } = WITHDRAW;
    const out = await call("sodax_leverage_quote", { action: "withdraw", ...anonymous });
    expect(out).toMatchObject({ status: "price", from: { amount: "1" }, prepareNeeds: ["fromAddress"] });
    expect(out).not.toHaveProperty("fromAddress");
    expect(vi.mocked(hubBalances)).not.toHaveBeenCalled();
  });

  it("prices with the addresses given, never a recipient defaulted to the sender", async () => {
    stubLeverage();
    holding(SHARES);
    const own = await call("sodax_leverage_quote", { action: "withdraw", ...WITHDRAW });
    expect(own).toMatchObject({ status: "price", prepareNeeds: [], fromAddress: USER });
    expect(own).not.toHaveProperty("toAddress");
    const other = `0x${"e".repeat(40)}`;
    const named = await call("sodax_leverage_quote", { action: "withdraw", ...WITHDRAW, toAddress: other });
    expect(named).toMatchObject({ status: "price", fromAddress: USER, toAddress: other });
  });

  it("refuses to prepare a withdraw while the store is full, after the shares and before any quote", async () => {
    const calls = stubLeverage();
    const full = storeFull();
    // Holding none is answered first.
    expect((await call("sodax_leverage_withdraw_prepare", WITHDRAW)).error?.code).toBe("NO_SHARES");
    expect(full).not.toHaveBeenCalled();
    holding(SHARES);
    const out = await call("sodax_leverage_withdraw_prepare", WITHDRAW);
    expect(out.error).toMatchObject({ code: "RATE_LIMITED", reason: "store" });
    expect(calls.map(({ path }) => path)).not.toContain("/quote/withdraw");
    expect(vi.mocked(isHubWallet)).not.toHaveBeenCalled();
    // A price reserves nothing.
    expect((await call("sodax_leverage_quote", { action: "withdraw", ...WITHDRAW })).status).toBe("price");
    expect(full).toHaveBeenCalledTimes(1);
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

  it.each([
    // $500 at $2,000 is 0.25 of the asset, which two of the asset a share makes 0.125 shares.
    ["usd", "500", "0.125"],
    ["asset", "0.5", "0.25"],
  ])("prices an amount in %s as the shares it names, which preparing takes", async (unit, amount, shares) => {
    stubLeverage();
    holding(SHARES);
    priced([VAULT.asset.address, 2000]);
    const out = await call("sodax_leverage_quote", { action: "withdraw", ...WITHDRAW, amount, unit });
    expect(out).toMatchObject({ status: "price", from: { amount: shares } });
    expect(out.nextAction).toMatchObject({
      options: [{ call: { tool: "sodax_leverage_withdraw_prepare", args: { amount: shares } } }],
    });
  });

  it('prices every share held for "max", whatever the unit', async () => {
    stubLeverage();
    holding(SHARES);
    const out = await call("sodax_leverage_quote", { action: "withdraw", ...WITHDRAW, amount: "max", unit: "usd" });
    expect(out).toMatchObject({ status: "price", from: { amount: "2" } });
  });

  it("asks for the amount and its unit again when USD has no price, never reading the dollars as shares", async () => {
    stubLeverage();
    holding(SHARES);
    const out = await call("sodax_leverage_quote", { action: "withdraw", ...WITHDRAW, amount: "500", unit: "usd" });
    expect(out.error).toMatchObject({ code: "INVALID_AMOUNT", field: "unit" });
    expect(out.nextAction).toMatchObject({
      type: "ask_user",
      question: "What is the amount to withdraw, and whether that amount is in shares or in the vault's asset?",
      answer: { fields: [{ name: "amount" }, { name: "unit", format: '"shares" or "asset"' }] },
    });
    expect(out.nextAction).not.toHaveProperty("options");
    const { args } = (out.nextAction.answer as { call: { args: Record<string, unknown> } }).call;
    expect(args).not.toHaveProperty("amount");
    expect(args).not.toHaveProperty("unit");
  });

  it("suggests an amount in shares, with its unit, when one counted in USD is too small to quote", async () => {
    // $1 is 1 of the asset, so 0.5 shares worth $0.5: the usual least, $1.5, is 1.5 shares.
    priced([VAULT.asset.address, 1], [VAULT.address, 1]);
    stubLeverage({ quotedAmount: "0" });
    holding(SHARES);
    const out = await call("sodax_leverage_quote", { action: "withdraw", ...WITHDRAW, amount: "1", unit: "usd" });
    expect(out.error).toMatchObject({ code: "AMOUNT_TOO_LOW", suggestedAmount: "1.5" });
    expect(out.nextAction).toMatchObject({
      type: "ask_user",
      options: [{ call: { args: { amount: "1.5", unit: "shares" } } }],
    });
  });

  it.each([
    ["usd", "5", "USD"],
    ["asset", "1.6", "the vault's asset"],
    [undefined, "1.6", "shares"],
  ])(
    "asks for a withdraw's amount too small to quote in its unit (%s), never in token units",
    async (unit, amount, words) => {
      // Priced above the usual least, so the plain ask for an amount.
      priced([VAULT.asset.address, 100], [VAULT.address, 100]);
      stubLeverage({ quotedAmount: "0" });
      holding(SHARES);
      const quote = { action: "withdraw", ...WITHDRAW, amount, ...(unit && { unit }) };
      const out = await call("sodax_leverage_quote", quote);
      expect(out.error?.code).toBe("AMOUNT_TOO_LOW");
      expect(out.nextAction).toMatchObject({
        type: "ask_user",
        question: `What is the amount to withdraw, in ${words}?`,
      });
    },
  );

  // Any larger amount is more than held, so neither a retry nor an ask for another amount can pass.
  it.each([
    ["no USD price", []],
    ["a price above the usual least", [[VAULT.address, 100]]],
  ] as [string, [string, number][]][])("ends when every share held quotes to nothing, with %s", async (_, prices) => {
    priced(...prices);
    stubLeverage({ quotedAmount: "0" });
    holding(SHARES);
    const out = await call("sodax_leverage_quote", { action: "withdraw", ...WITHDRAW, amount: "max" });
    expect(out.error).toMatchObject({ code: "AMOUNT_TOO_LOW", held: "2" });
    expect(out.error?.suggestedAmount).toBeUndefined();
    expect(out.nextAction).toEqual({ type: "done" });
    expect(out.nextStep).not.toContain("$");
  });

  it("asks at once for every argument a withdraw quote lacks", async () => {
    stubLeverage();
    const quote = { action: "withdraw", vault: VAULT.name, fromChain: WITHDRAW.fromChain, amount: "1" };
    const out = await call("sodax_leverage_quote", quote);
    expect(out.error).toMatchObject({ code: "UNKNOWN_TOKEN", missing: ["toChain", "toToken"] });
    expect(out.nextAction).toMatchObject({
      type: "ask_user",
      answer: { fields: [{ name: "toChain" }, { name: "toToken" }] },
    });
    const chain = await call("sodax_leverage_quote", { ...quote, toToken: "USDC" });
    expect(chain.error).toMatchObject({ code: "UNSUPPORTED_CHAIN", missing: ["toChain"] });
  });

  it("ends when every share held quotes to nothing and is worth less than the usual least", async () => {
    // At $0.005 a share, the 2 held are worth $0.01: a suggested $1.5 would be more than held, and "max" quotes 0 again.
    priced([VAULT.address, 0.005]);
    stubLeverage({ quotedAmount: "0" });
    holding(SHARES);
    const out = await call("sodax_leverage_quote", { action: "withdraw", ...WITHDRAW, amount: "max" });
    expect(out.error).toMatchObject({ code: "AMOUNT_TOO_LOW", held: "2" });
    expect(out.error?.suggestedAmount).toBeUndefined();
  });

  it("names what the vault holds when a withdraw finds no route, asking for another amount or token", async () => {
    // 120 of the asset at $100.
    priced([VAULT.asset.address, 100]);
    const calls = stubLeverage({
      respond: path => (path === "/quote/withdraw" ? Response.json(NO_PATH, { status: 422 }) : undefined),
    });
    holding(SHARES);
    const out = await call("sodax_leverage_quote", { action: "withdraw", ...WITHDRAW });
    expect(out.error).toMatchObject({ code: "SWAP_REJECTED", reason: "no_route", totalAssetsUsd: "12000.00" });
    expect(out.nextStep).toContain(`${VAULT.name} holds about $12,000 in all`);
    // The vault is read once for the quote, its refusal included.
    expect(calls.filter(({ path }) => path.startsWith("/total-assets?"))).toHaveLength(1);
    expect(out.nextAction).toMatchObject({
      type: "ask_user",
      answer: { fields: [{ name: "amount" }, { name: "toToken", optional: true }] },
    });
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

  it("refuses a hub wallet as toAddress, the signer's from any chain a deposit starts from or anyone's", async () => {
    stubLeverage();
    holding(SHARES);
    // One per chain: the signer's Avalanche hub wallet, never deployed, has no code to tell it by.
    const avaxHub = `0x${"b".repeat(40)}`;
    vi.mocked(userHubWallet).mockImplementation(async chainKey => (chainKey === "0xa86a.avax" ? avaxHub : HUB_WALLET));
    for (const toAddress of [HUB_WALLET, avaxHub]) {
      const own = await call("sodax_leverage_withdraw_prepare", { ...WITHDRAW, toAddress });
      expect(own.error).toMatchObject({ code: "INVALID_ADDRESS", field: "toAddress" });
      expect(own.error?.message).toContain("the signing wallet's SODAX account");
    }
    const anyones = `0x${"e".repeat(40)}`;
    vi.mocked(isHubWallet).mockImplementation(async address => address === anyones);
    const other = await call("sodax_leverage_withdraw_prepare", { ...WITHDRAW, toAddress: anyones });
    expect(other.error).toMatchObject({ code: "INVALID_ADDRESS", field: "toAddress" });
    expect(vi.mocked(buildMessage)).not.toHaveBeenCalled();
    // Refused before the API builds anything.
    const paths = vi.mocked(globalThis.fetch).mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(paths.filter(path => path.endsWith("/intents/withdraw"))).toEqual([]);
    vi.mocked(isHubWallet).mockResolvedValue(false);
  });

  it("refuses to prepare a withdraw while the hub can't tell whether toAddress is a hub wallet", async () => {
    stubLeverage();
    holding(SHARES);
    vi.mocked(isHubWallet).mockRejectedValue(new Error("SDK call failed"));
    const out = await call("sodax_leverage_withdraw_prepare", { ...WITHDRAW, toAddress: `0x${"e".repeat(40)}` });
    expect(out.error?.code).toBe("CHAIN_UNAVAILABLE");
    expect(vi.mocked(buildMessage)).not.toHaveBeenCalled();
    vi.mocked(isHubWallet).mockResolvedValue(false);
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

  // The API builds a withdraw with no partner fee (its SDK sets no default one): one there was never asked for.
  it("refuses a withdraw the API built with a partner fee of its own", async () => {
    stubLeverage({ withdrawFee: { address: `0x${"8".repeat(40)}`, percentage: 100 } });
    holding(SHARES);
    const out = await call("sodax_leverage_withdraw_prepare", WITHDRAW);
    expect(out.error?.code).toBe("SWAP_MISMATCH");
    expect(vi.mocked(buildMessage)).not.toHaveBeenCalled();
  });

  it("refuses an intent that pays someone else", async () => {
    stubLeverage({ intent: { dstAddress: `0x${"9".repeat(40)}` } });
    holding(SHARES);
    const out = await call("sodax_leverage_withdraw_prepare", WITHDRAW);
    expect(out.error?.code).toBe("SWAP_MISMATCH");
    expect(vi.mocked(buildMessage)).not.toHaveBeenCalled();
  });

  it("prepares a withdraw from Sonic as the wallet router running the checked intent's calls", async () => {
    stubLeverage();
    holding(SHARES);
    const out = await call("sodax_leverage_withdraw_prepare", { ...WITHDRAW, fromChain: "sonic" });
    expect(out).toMatchObject({ status: "ready", operation: "withdraw", from: { chain: { key: "sonic" } } });
    const [step, ...rest] = out.steps as EvmStep[];
    expect(rest).toEqual([]);
    const record = await leverageRecords.get(out.quoteId as string);
    if (!record || record === "key_mismatch") throw new Error("no record");
    expect(record).toMatchObject({ operation: "withdraw", srcChainKey: "sonic", srcAddress: USER });
    expect(step).toMatchObject({ kind: "withdraw", chainId: 146, tx: { from: USER, value: "0x0" } });
    expect(step.tx.to.toLowerCase()).toBe(spokeChainConfig.sonic.addresses.walletRouter.toLowerCase());
    expect(step.tx.data.toLowerCase()).toBe(`0x65a3b0a5${record.relayData.payload.slice(2)}`.toLowerCase());
  });

  it.each([
    ["comes from another sender", { from: `0x${"7".repeat(40)}` }],
    ["carries value", { value: "1" }],
  ])("refuses a Sonic withdraw whose API transaction %s", async (_what, withdrawTx) => {
    stubLeverage({ withdrawTx });
    holding(SHARES);
    const out = await call("sodax_leverage_withdraw_prepare", { ...WITHDRAW, fromChain: "sonic" });
    expect(out.error?.code).toBe("SWAP_MISMATCH");
    expect(await leverageRecords.keptNow()).toBe(0);
  });

  it("refuses a withdraw's cancel with UNSUPPORTED_SOURCE, storing and relaying nothing", async () => {
    const calls = stubLeverage();
    holding(SHARES);
    const { quoteId } = await call("sodax_leverage_withdraw_prepare", WITHDRAW);
    const prepared = calls.length;
    const out = await call("sodax_leverage_cancel", { txHash: TX, quoteId, cancelTxHash: `0x${"b".repeat(64)}` });
    expect(out.error?.code).toBe("UNSUPPORTED_SOURCE");
    expect(out.terminal).toBe(true);
    expect(calls.slice(prepared)).toEqual([]);
    expect(await leverageRecords.get(quoteId as string)).not.toHaveProperty("cancelTxHash");
  });
});
