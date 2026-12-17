/**
 * Canary money market run: the money market tools, the way an agent calls them, against a server with them on. Run by
 * hand only; `.github/workflows/e2e-canary.yml` doesn't run it. Locally, see the README.
 *
 * Without a wallet key it is a dry run: the reserves, a position, and a supply built up to the transactions a wallet
 * would sign. Nothing is signed. With `E2E_WALLET_PRIVATE_KEY` it moves real funds on Arbitrum (canary runs on mainnet
 * chains): a supply of USDC, the position read back, then a withdraw of it; with `E2E_BORROW=1` a borrow of a tenth of
 * it and a repay of "max" (or of all the wallet holds, when that is less) come before the withdraw. Each action is
 * followed through its result's `nextAction` until terminal.
 *
 * Env: MCP_URL (with `?profile=moneyMarket`), SODAX_API_KEY; optional E2E_WALLET_PRIVATE_KEY, AMOUNT (default 1, at
 * most 20), E2E_BORROW=1, RPC_CONFIG (the server's, for its Arbitrum `rpcUrl`). It prints only text it builds: never
 * an error object, its message or an env value. From `src/` it imports types and helpers of constants.ts, so no SDK
 * code runs in the process that holds the key.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spokeChainConfig } from "@sodax/types";
import {
  http,
  BaseError,
  type Hex,
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  parseUnits,
  publicActions,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arbitrum } from "viem/chains";
import { isRecord, isRpcUrl, parseRpcConfigJson, sameHex } from "../../src/constants.js";
import type { MmTrack } from "../../src/services/moneyMarket/track.js";
import type { MmAction, MmQuote } from "../../src/services/moneyMarket/types.js";
import type { EvmStep } from "../../src/services/shared/sources/types.js";
import type { NextAction } from "../../src/tools/nextAction.js";

/** A failure whose reason this script wrote itself. */
class Failure extends Error {}

const CHAIN = "0xa4b1.arbitrum";
const { assetManager: ASSET_MANAGER, connection: CONNECTION } = spokeChainConfig[CHAIN].addresses;
const USDC = spokeChainConfig[CHAIN].supportedTokens.USDC;
// An address no one holds a key to: a dry run prepares for it.
const DRY_SENDER = "0x000000000000000000000000000000000000dEaD";
const DEFAULT_RETRY_SEC = 15;
// A build is followed for 45 minutes by the server; a run that long has failed.
const TRACK_TIMEOUT_MS = 15 * 60_000;

type Failed = { status?: string; error?: { code?: string; reason?: string; maxAmount?: string } };
type Decided = { nextAction?: NextAction; terminal?: boolean; outcome?: string; nextStep?: string };
type Prepared = (MmQuote | (Omit<Partial<MmQuote>, "status"> & { status: "error" })) & Failed & Decided;
type Tracked = Partial<MmTrack> & Failed & Decided;
interface Markets extends Failed {
  reserves?: { symbol?: string; state?: string; chains?: { chain?: { key?: string } }[] }[];
}
interface Position extends Failed {
  healthFactor?: number | null;
  rows?: { symbol?: string; supplied?: string; borrowed?: string; tokens?: { address?: string }[] }[];
}

const log = (text: string) => console.log(text);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function expect(ok: boolean, what: string): asserts ok {
  if (!ok) throw new Failure(what);
}

function readEnv() {
  const { MCP_URL, SODAX_API_KEY, E2E_WALLET_PRIVATE_KEY, AMOUNT, E2E_BORROW } = process.env;
  const amount = AMOUNT || "1";
  if (!MCP_URL || !URL.canParse(MCP_URL)) throw new Failure("MCP_URL must be the server's /mcp URL");
  if (!SODAX_API_KEY) {
    throw new Failure("SODAX_API_KEY is required: the moneyMarket profile refuses keyless connections");
  }
  // A typo can't send more than a run needs.
  if (!/^\d+(?:\.\d+)?$/.test(amount) || Number(amount) > 20 || Number(amount) <= 0) {
    throw new Failure("AMOUNT must be a plain decimal above 0, at most 20");
  }
  if (E2E_WALLET_PRIVATE_KEY && !/^0x[0-9a-fA-F]{64}$/.test(E2E_WALLET_PRIVATE_KEY)) {
    throw new Failure("E2E_WALLET_PRIVATE_KEY must be 0x + 64 hex");
  }
  return {
    mcpUrl: new URL(MCP_URL),
    apiKey: SODAX_API_KEY,
    account: E2E_WALLET_PRIVATE_KEY ? privateKeyToAccount(E2E_WALLET_PRIVATE_KEY as Hex) : undefined,
    amount,
    borrows: E2E_BORROW === "1",
  };
}
type Env = ReturnType<typeof readEnv>;

/** Arbitrum's RPC from `RPC_CONFIG`, read as the server reads it; none for viem's default. Never its value in a message. */
function rpcUrl(): string | undefined {
  const config = parseRpcConfigJson(process.env.RPC_CONFIG?.trim() ?? "");
  const entry = isRecord(config) ? config[CHAIN] : undefined;
  const url = isRecord(entry) && typeof entry.rpcUrl === "string" ? entry.rpcUrl.trim() : undefined;
  return isRpcUrl(url) ? url : undefined;
}

const walletOf = (account: NonNullable<Env["account"]>) =>
  createWalletClient({ account, chain: arbitrum, transport: http(rpcUrl()) }).extend(publicActions);
type Wallet = ReturnType<typeof walletOf>;

/** One tool call on a fresh connection: the server is stateless per request. A refusal is returned, not thrown. */
async function callTool<Out>({ mcpUrl, apiKey }: Env, name: string, args: Record<string, unknown>): Promise<Out> {
  const client = new Client({ name: "sodax-canary-money-market", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(mcpUrl, { requestInit: { headers: { "x-api-key": apiKey } } }),
    );
    const result = await client.callTool({ name, arguments: args });
    return (result.structuredContent ?? {}) as Out;
  } finally {
    await client.close();
  }
}

const refusal = ({ status, error }: Failed) =>
  `${error?.code ?? status ?? "no result"}${error?.reason ? ` (${error.reason})` : ""}`;

/**
 * The server builds what the key signs, so the shape is checked first: every step on Arbitrum with no ETH; a supply
 * or a repay an approve of exactly the amount to the asset manager (when the allowance is short, after a reset to 0
 * when it isn't 0) and then one call of the asset manager; a withdraw or a borrow one call of the chain's connection.
 * Names the first field that differs.
 */
function stepMismatch(action: MmAction, steps: EvmStep[], amount: bigint): string | undefined {
  const sendsIn = action === "supply" || action === "repay";
  const kinds = steps.map(({ kind }) => kind).join(",");
  const approves = sendsIn && (kinds === `approve,${action}` || kinds === `reset_approve,approve,${action}`);
  if (kinds !== action && !approves) return `steps: ${kinds}`;
  const approveOf = (value: bigint) =>
    encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ASSET_MANAGER, value] });
  for (const [i, { kind, chainId, tx }] of steps.entries()) {
    const checks: [string, boolean][] = [
      ["chainId", chainId === arbitrum.id],
      ["tx.value", BigInt(tx.value) === 0n],
      kind === "approve" || kind === "reset_approve"
        ? ["tx.to", sameHex(tx.to, USDC.address)]
        : ["tx.to", sameHex(tx.to, sendsIn ? ASSET_MANAGER : CONNECTION)],
      ["tx.data", kind === action || sameHex(tx.data, approveOf(kind === "approve" ? amount : 0n))],
    ];
    const field = checks.find(([, ok]) => !ok)?.[0];
    if (field) return `step ${i + 1} (${kind}) ${field}`;
  }
}

/** A prepare that must come back ready to sign, with the track call its wallet send names. */
async function prepare(env: Env, action: MmAction, args: Record<string, unknown>) {
  const out = await callTool<Prepared>(env, `sodax_mm_${action}_prepare`, args);
  // This run agrees to nothing on its own: a health factor under the warn line stops it.
  expect(out.lowHealthFactor === undefined, `${action} prepare warns of a low health factor`);
  if (out.status !== "ready") return { refused: out };
  const next = out.nextAction;
  expect(next?.type === "wallet_send", `${action} prepare: a ready result without a wallet_send`);
  expect(next.afterSend.tool === "sodax_mm_submit_and_track", `${action} prepare doesn't lead to track`);
  const leg = out.send ?? out.receive;
  expect(leg !== undefined, `${action} prepare names no amount`);
  const mismatch = stepMismatch(action, out.steps as EvmStep[], parseUnits(leg.amount, USDC.decimals));
  expect(!mismatch, `${action} prepare: unexpected ${mismatch}`);
  log(`${action} prepare: ${out.steps.map(({ kind }) => kind).join(", ")}, ${leg.amount} ${leg.symbol}`);
  return { quote: out, afterSend: next.afterSend };
}

/** Sends the steps in order, each mined before the next; the last one's hash is returned as soon as it is sent. */
async function sendSteps(wallet: Wallet, steps: EvmStep[]): Promise<Hex> {
  for (const [i, step] of steps.entries()) {
    const hash = await wallet.sendTransaction({
      to: step.tx.to as Hex,
      data: step.tx.data as Hex,
      value: BigInt(step.tx.value),
    });
    log(`${step.kind}: ${hash}`);
    if (i === steps.length - 1) return hash;
    const receipt = await wallet.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== "success") throw new Failure(`${step.kind} reverted`);
  }
  throw new Failure("no step to send");
}

/** Follows a sent action through each result's `nextAction` until it is terminal. Never sends anything again. */
async function track(env: Env, action: MmAction, call: { tool: string; args: Record<string, unknown> }, txHash: Hex) {
  const deadline = Date.now() + TRACK_TIMEOUT_MS;
  let next = { tool: call.tool, args: { ...call.args, txHash } as Record<string, unknown> };
  while (Date.now() < deadline) {
    const out = await callTool<Tracked>(env, next.tool, next.args).catch((error: unknown) => {
      // The client's request timeout, the rate limiter, a dropped connection: ask again.
      log(`${describe(error)}, retrying`);
    });
    if (!out) {
      await sleep(DEFAULT_RETRY_SEC * 1000);
      continue;
    }
    log(`${action}: ${out.error?.code ?? out.status}${out.terminal ? ` (${out.outcome ?? "no outcome"})` : ""}`);
    if (out.terminal) {
      // `sent`: a payout whose last hop this server couldn't see arrive.
      expect(out.outcome === "succeeded" || out.outcome === "sent", `${action} ended ${refusal(out)}`);
      return;
    }
    const step = out.nextAction;
    expect(step?.type === "call_tool", `${action}: track asks for a ${step?.type ?? "missing action"}`);
    next = { tool: step.tool, args: step.args };
    await sleep(Math.max(step.afterSec, 1) * 1000);
  }
  throw new Failure(`${action} not terminal after ${TRACK_TIMEOUT_MS / 60_000} minutes`);
}

/** Prepares, sends and follows one action; a refusal is returned for the caller to decide on. */
async function act(env: Env, wallet: Wallet, action: MmAction, args: Record<string, unknown>) {
  const prepared = await prepare(env, action, args);
  if (!prepared.quote) return prepared.refused;
  const hash = await sendSteps(wallet, prepared.quote.steps as EvmStep[]);
  await track(env, action, prepared.afterSend, hash);
}

async function readPosition(env: Env, address: string) {
  const position = await callTool<Position>(env, "sodax_mm_position", { chain: CHAIN, address });
  expect(position.rows !== undefined, `position: ${refusal(position)}`);
  const row = position.rows.find(({ tokens }) => tokens?.some(token => sameHex(token.address ?? "", USDC.address)));
  log(
    `position: ${row?.supplied ?? "0"} USDC supplied, ${row?.borrowed ?? "0"} borrowed, health factor ${position.healthFactor ?? "none"}`,
  );
  return row;
}

async function run(): Promise<void> {
  const env = readEnv();

  const listed = await callTool<Markets>(env, "sodax_mm_markets", { chain: CHAIN, token: "USDC" });
  const [reserve] = listed.reserves ?? [];
  expect(reserve !== undefined, `markets: ${refusal(listed)}`);
  expect(reserve.chains?.[0]?.chain?.key === CHAIN, "markets: no Arbitrum figures for USDC");
  log(`markets: ${reserve.symbol} is ${reserve.state}`);

  const address = env.account?.address ?? DRY_SENDER;
  const supply = { chain: CHAIN, token: USDC.address, amount: env.amount, address };

  if (!env.account) {
    await readPosition(env, address);
    // The burn address may hold no USDC: the balance refusal is then the last check before the build.
    const dry = await prepare(env, "supply", supply);
    expect(
      dry.quote !== undefined || dry.refused?.error?.reason === "balance",
      `supply prepare: ${refusal(dry.refused ?? {})}`,
    );
    return log("dry run: nothing signed");
  }

  const wallet = walletOf(env.account);
  const supplied = await act(env, wallet, "supply", supply);
  expect(!supplied, `supply prepare: ${refusal(supplied ?? {})}`);
  const row = await readPosition(env, address);
  expect(Number(row?.supplied ?? 0) >= Number(env.amount), "the position doesn't show the supply");

  if (env.borrows) {
    const tenth = (Number(env.amount) / 10).toFixed(USDC.decimals);
    const borrowed = await act(env, wallet, "borrow", { ...supply, amount: tenth });
    expect(!borrowed, `borrow prepare: ${refusal(borrowed ?? {})}`);
    // The debt has accrued since the borrow, and a partner fee came out of it: a wallet holding only what was borrowed
    // holds less than "max", and the refusal names what it holds.
    const repaid = await act(env, wallet, "repay", { ...supply, amount: "max" });
    if (repaid) {
      const held = repaid.error?.maxAmount;
      expect(repaid.error?.reason === "balance" && Number(held) > 0, `repay prepare: ${refusal(repaid)}`);
      log(`repay: ${held} USDC, all the wallet holds`);
      const less = await act(env, wallet, "repay", { ...supply, amount: held });
      expect(!less, `repay prepare: ${refusal(less ?? {})}`);
    }
    await readPosition(env, address);
  }

  // Dust a repay of "max" left owed can keep the last of the collateral in: the refusal names what comes out.
  const withdrawn = await act(env, wallet, "withdraw", supply);
  if (withdrawn) {
    const most = withdrawn.error?.maxAmount;
    expect(withdrawn.error?.reason === "health_factor" && Number(most) > 0, `withdraw prepare: ${refusal(withdrawn)}`);
    log(`withdraw: ${most} USDC, the most the debt left lets out`);
    const less = await act(env, wallet, "withdraw", { ...supply, amount: most });
    expect(!less, `withdraw prepare: ${refusal(less ?? {})}`);
  }
  await readPosition(env, address);
}

/** viem errors by name and short message (no URL or request body); anything else by name. */
function describe(error: unknown): string {
  if (error instanceof BaseError) return `${error.name}: ${error.shortMessage}`;
  return error instanceof Error ? error.name : typeof error;
}

run().catch((error: unknown) => {
  // Only text this script builds: an error's own message may carry what the server or a node said.
  console.error(`FAILED: ${error instanceof Failure ? error.message : describe(error)}`);
  process.exitCode = 1;
});
