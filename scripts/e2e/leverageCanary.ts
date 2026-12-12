/**
 * Canary leverage dry run: the leverage tools, the way an agent calls them, against a server with them on, up to the
 * transactions a wallet would sign. Nothing is signed or sent, so no funded wallet is needed: it checks the vault
 * reads, a deposit's build against the server's checks, and that a withdraw from an address with no shares is refused
 * naming why. `.github/workflows/e2e-canary.yml` doesn't run it yet; locally, see the README.
 *
 * Env: MCP_URL (with `?profile=leverage`), SODAX_API_KEY. It prints only text it builds, as the swap canary does.
 * It imports no SDK code: only the packaged config (`@sodax/types`), for the address a build must call.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spokeChainConfig } from "@sodax/types";

// An address no one holds a key to: it can be prepared for, and holds no shares.
const EVM_SENDER = "0x000000000000000000000000000000000000dEaD";
// A withdraw's recipient: a sender's own default would be the burn address, which is refused before any read.
const EVM_RECIPIENT = "0x000000000000000000000000000000000000bEEF";

class Failure extends Error {}

interface Result {
  status?: string;
  error?: { code?: string };
  nextAction?: { type?: string; afterSend?: { tool?: string } };
  vaults?: { name?: string; netAprPercent?: number | null }[];
  usdOut?: string | null;
  steps?: { kind?: string; chainId?: number; tx?: { to?: string } }[];
  to?: { expectedAmount?: string };
}

function readEnv(): { mcpUrl: URL; apiKey: string } {
  const { MCP_URL, SODAX_API_KEY } = process.env;
  if (!MCP_URL || !URL.canParse(MCP_URL)) throw new Failure("MCP_URL must be the server's /mcp URL");
  if (!SODAX_API_KEY) throw new Failure("SODAX_API_KEY is required: the leverage profile refuses keyless connections");
  return { mcpUrl: new URL(MCP_URL), apiKey: SODAX_API_KEY };
}

/** One tool call on a fresh connection: the server is stateless per request. A refusal is returned, not thrown. */
async function callTool(env: { mcpUrl: URL; apiKey: string }, name: string, args: Record<string, unknown>) {
  const client = new Client({ name: "sodax-canary-leverage", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(env.mcpUrl, { requestInit: { headers: { "x-api-key": env.apiKey } } }),
    );
    const result = await client.callTool({ name, arguments: args });
    return (result.structuredContent ?? {}) as Result;
  } finally {
    await client.close();
  }
}

const expect = (ok: boolean, what: string) => {
  if (!ok) throw new Failure(what);
};

async function run(): Promise<void> {
  const env = readEnv();

  const listed = await callTool(env, "sodax_leverage_vaults", {});
  const vaults = listed.vaults ?? [];
  expect(vaults.length > 0, `vaults: ${listed.error?.code ?? "none listed"}`);
  const [vault] = vaults;
  expect(typeof vault.name === "string", "a vault without a name");
  console.log(`vaults: ${vaults.map(({ name }) => name).join(", ")}`);

  const deposit = { vault: vault.name, fromChain: "arbitrum", fromToken: "USDC", amount: "5" };
  const price = await callTool(env, "sodax_leverage_quote", { action: "deposit", ...deposit });
  expect(price.status === "price", `deposit quote: ${price.error?.code ?? price.status}`);
  // The market check prices the shares through the solver oracle: unpriced, it is skipped for every vault swap.
  expect(price.usdOut != null, "the oracle doesn't price the vault's shares, so no market check runs");
  console.log(`deposit quote: about ${price.to?.expectedAmount} shares for 5 USDC`);

  const ready = await callTool(env, "sodax_leverage_deposit_prepare", { ...deposit, fromAddress: EVM_SENDER });
  const last = ready.steps?.at(-1);
  expect(ready.status === "ready", `deposit prepare: ${ready.error?.code ?? ready.status}`);
  expect(last?.kind === "deposit" && last.chainId === 42161, "the deposit isn't a deposit step on Arbitrum");
  expect(
    last?.tx?.to?.toLowerCase() === spokeChainConfig["0xa4b1.arbitrum"].addresses.assetManager.toLowerCase(),
    "the deposit doesn't call Arbitrum's asset manager",
  );
  expect(ready.nextAction?.afterSend?.tool === "sodax_leverage_submit_and_track", "prepare doesn't lead to track");
  console.log(`deposit prepare: ${ready.steps?.map(step => step.kind).join(", ")}`);

  const withdraw = await callTool(env, "sodax_leverage_withdraw_prepare", {
    vault: vault.name,
    fromChain: "arbitrum",
    fromAddress: EVM_SENDER,
    amount: "max",
    toChain: "arbitrum",
    toToken: "USDC",
    toAddress: EVM_RECIPIENT,
  });
  expect(withdraw.error?.code === "NO_SHARES", `withdraw: ${withdraw.error?.code ?? withdraw.status}, not NO_SHARES`);
  console.log("withdraw without shares: NO_SHARES");
  console.log("dry run: nothing signed");
}

run().catch((error: unknown) => {
  // Only text this script builds: an error's own message may carry what the server or a node said.
  console.error(
    error instanceof Failure
      ? `FAILED: ${error.message}`
      : `FAILED: ${error instanceof Error ? error.name : typeof error}`,
  );
  process.exitCode = 1;
});
