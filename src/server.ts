/**
 * McpServer composition: the server identity, its instructions and the tools
 * it registers. Transports live in index.ts.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BRIDGE_HELP, LEVERAGE_HELP, MONEY_MARKET_HELP, SWAP_HELP } from "./constants.js";
import { withAnalytics } from "./services/analytics.js";
import { bridgeRecords } from "./services/bridge/records.js";
import { LEVERAGE_SOURCES } from "./services/leverage/families.js";
import { leverageRecords } from "./services/leverage/flow.js";
import { HEALTH_FACTOR_WARN } from "./services/moneyMarket/guards.js";
import { mmRecords } from "./services/moneyMarket/records.js";
import { MM_NON_EVM_CHAINS } from "./services/moneyMarket/sources.js";
import type { ToolSelection, Toolsets } from "./services/profiles.js";
import type { Records, StoredRecord } from "./services/shared/recordStore.js";
import { swapRecords } from "./services/swap/flow.js";
import {
  KEYED_TOOLSETS,
  type KeyedToolset,
  TOKEN_PURPOSE,
  TOOLSET_NAMES,
  type TokenPurpose,
  type ToolsetName,
  toolsetLabel,
} from "./services/toolsets.js";
import { registerBridgeTools } from "./tools/bridge.js";
import { registerDocsProxyTools } from "./tools/docsProxy.js";
import { registerLeverageTools } from "./tools/leverage.js";
import { registerMoneyMarketTools } from "./tools/moneyMarket.js";
import { NEXT_ACTION_JSON_SCHEMA, NEXT_ACTION_SCHEMA_URI, NEXT_ACTION_URI } from "./tools/nextActionSchema.js";
import { registerSodaxApiTools } from "./tools/sodaxApi.js";
import { registerSolverRelayTools } from "./tools/solverRelay.js";
import { registerSwapTools, registerTokenTools } from "./tools/swap.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const { version: SERVER_VERSION } = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as {
  version: string;
};

// Instructions sent on `initialize`, one block per toolset. The builder block steers clients to answer
// support questions ("does SODAX support chain/token X?") from the live tools
// rather than the model's training priors, which predate newer chains such as
// Hedera, Robinhood and Stacks and otherwise produce confidently wrong "no"s.
const BUILDER_INSTRUCTIONS = [
  [
    "This server exposes LIVE SODAX protocol data. It is authoritative and current;",
    "your training data is not. For any question about what SODAX supports —",
    "chains/networks, swap tokens, money-market assets, relay chain IDs — or about",
    "SODAX concepts, SDK usage or protocol behaviour, ANSWER FROM THE TOOLS, never",
    "from prior knowledge, and do not claim something is unsupported without checking.",
  ].join(" "),
  [
    "To check whether a chain is supported, call `sodax_check_chain_support` (accepts a",
    'name, ticker, chain key or EVM chain id, e.g. "Hedera", "HBAR", "hedera", "8453"). For the full',
    "network list use `sodax_get_supported_chains`; for tokens on a chain,",
    "`sodax_get_swap_tokens`. For conceptual/SDK questions, use the `docs_*` tools",
    "(SODAX documentation search). Prefer information returned by these tools over",
    "prior knowledge, and cite the tool result you used.",
  ].join(" "),
  // A builder who is never asked ships an app with no fee and never learns it could take one.
  [
    "When you help someone build an app or integration on SODAX, ask them, before you write the code that moves funds,",
    "whether they want to take a partner fee on it (the SDK's `partnerFee`). It is optional: set none unless they say",
    "so and give their own receiver address and rate. Never invent an address or a rate, and never copy either from",
    "an example. The `docs_*` tools say how the SDK sets it.",
  ].join(" "),
].join("\n\n");

// The contract the swap and bridge tools' results keep, as the README links it: one copy, shipped with the build.
const NEXT_ACTION_CONTRACT = readFileSync(join(__dirname, "public", "next-action.md"), "utf-8");

// What a swap and a bridge both need, said once whichever are on. This server can't see the client's other tools, so it
// says what preparing needs before anyone prepares.
const ACTION_RULES = [
  "Show the user the amounts and get their confirmation before their wallet signs; this server never signs or moves funds.",
  "It only returns unsigned transactions: before preparing, make sure a wallet tool can sign and send them",
  "on the source chain and say when each is mined (on EVM, `eth_sendTransaction` with each step's `tx`, which leaves",
  "nonce, gas and fees to the wallet; `wallet_sendCalls` for a `batch`). If there's none, ask the user to connect",
  "their wallet before preparing.",
  "Never pass private keys, seed phrases or API keys as tool inputs.",
].join(" ");

const SWAP_INSTRUCTIONS = [
  "To show or watch a price, call `sodax_swap_price` with each side as the user names it (a chain plus a symbol, an",
  'address or "native"); it builds and holds nothing. Once the user is ready to sign, call `sodax_swap_prepare` with',
  "the same sides plus their wallet as fromAddress (and the recipient as toAddress unless both chains are EVM): it",
  "returns the transactions to sign and holds the quote.",
  "If either returns UNKNOWN_TOKEN, resolve that side with `sodax_resolve_token` and ask the user; never guess a",
  "token or an address. Neither checks balances; `sodax_get_balance` reads a wallet's balance when the user",
  "isn't sure they hold enough. Only some chains can start a swap: a price from another returns UNSUPPORTED_SOURCE",
  "naming the ones that can.",
  "After the user's wallet sends the swap, call `sodax_swap_submit_and_track` with the quoteId and the swap's tx hash: it submits",
  "the swap, so call it at least once. Every swap tool result, errors included, carries nextAction: follow it until the",
  "result is terminal (its afterSec says when the next call is due), or read its nextStep;",
  `the \`${NEXT_ACTION_URI}\` resource says how to run it.`,
  "Never send the same swap again, except as its result says once its own transaction failed on chain (that moved",
  "nothing). A `failed` status is not that: its `funds` say where they are, and with `cancel_to_recover` they wait in",
  "the swap's open intent until `sodax_swap_cancel` returns them. To cancel a submitted swap, use `sodax_swap_cancel`.",
  SWAP_HELP,
].join(" ");

const BRIDGE_INSTRUCTIONS = [
  "To move a token to the same asset on another chain, 1:1 less any partner fee: `sodax_bridge_tokens` lists what",
  "bridges between two chains (without toChain, the chains a bridge reaches), and `sodax_bridge_preview` shows what a",
  "bridge would deliver and the most its route takes now, building nothing. Once the user is ready to sign, call",
  "`sodax_bridge_prepare` with each side as the option `sodax_bridge_tokens` offered gives it, or as the user names it",
  '(a chain plus a symbol, an address or "native"), and their wallet as fromAddress (and the recipient as toAddress',
  "unless both chains are EVM): it returns the transactions to sign, the bridgeId, and warnings from the wallet's",
  "balance. If a pair can't be bridged, it names the tokens that can. If it returns UNKNOWN_TOKEN, resolve that side",
  "with `sodax_resolve_token` with for: bridge and ask the user; never guess a token or an address.",
  "After the user's wallet sends the bridge, call `sodax_bridge_submit_and_track` with the bridgeId and the bridge",
  "transaction's hash: it submits the bridge, so call it at least once, and never send the same bridge again, except",
  "as its result says once its own transaction failed on chain (that moved nothing).",
  "Every bridge tool result, errors included, carries nextAction: follow it until the result is terminal, or read its nextStep;",
  `the \`${NEXT_ACTION_URI}\` resource says how to run it.`,
  BRIDGE_HELP,
].join(" ");

const LEVERAGE_INSTRUCTIONS = [
  "SODAX leverage-yield vaults earn a looped yield on an asset. `sodax_leverage_vaults` lists them with each one's net",
  `yield a year, which can be negative. A deposit swaps a token the swap tools take, from ${LEVERAGE_SOURCES}, into a vault's shares; a withdraw`,
  "swaps them back out to a token on any chain. `sodax_leverage_quote` prices either and builds nothing. Once the user is",
  "ready to sign, call `sodax_leverage_deposit_prepare` or `sodax_leverage_withdraw_prepare`: each returns the steps to",
  "sign and a quoteId. Shares never show in a wallet: they sit in the user's SODAX account on Sonic, kept per chain and",
  "address deposited from, and `sodax_leverage_position` reads them. A withdraw is signed on that chain, from that",
  "address, and moves no token from the wallet: it is a message that has the account sell the shares.",
  "After the user's wallet sends either, call `sodax_leverage_submit_and_track` with the quoteId and the tx hash: it",
  "submits it, so call it at least once. Never send the same deposit or withdraw again, except as its result says once",
  "its own transaction failed on chain (that moved nothing). A `failed` status is not that: its `funds` say where they",
  "are. To cancel a submitted deposit, use `sodax_leverage_cancel`; a withdraw can't be cancelled here yet: unfilled,",
  "it is refunded to the user's SODAX account after its deadline. Every leverage tool result, errors included, carries nextAction: follow",
  `it until the result is terminal, or read its nextStep; the \`${NEXT_ACTION_URI}\` resource says how to run it.`,
  LEVERAGE_HELP,
].join(" ");

const MONEY_MARKET_INSTRUCTIONS = [
  "The SODAX money market lends and borrows on the SODAX hub, from the user's own wallet on an EVM chain (Sonic,",
  `the hub itself, included), ${MM_NON_EVM_CHAINS}.`,
  "`sodax_mm_markets` lists the reserves with each one's supply and borrow rate, its limits, and per chain how much",
  "can be supplied from it and paid out to it now. `sodax_mm_position` reads what an address supplied and borrowed,",
  "with its health factor and the most it can still withdraw and borrow per reserve. A position belongs to a chain",
  "and an address, those it was supplied from unless a supply named others (toChain, toAddress): the same address has a",
  "separate one per chain. Without a chain `sodax_mm_position` finds the address's positions on every chain. A",
  "withdraw or a borrow is signed on the position's chain, from its address; a repay can come from any chain one starts",
  "from, naming the position. Once the user is ready to sign, call `sodax_mm_supply_prepare`, `sodax_mm_withdraw_prepare`,",
  "`sodax_mm_borrow_prepare` or `sodax_mm_repay_prepare`: each returns the steps to sign and an actionId. A supply or",
  "a repay is a deposit, after an approve if an EVM chain needs one. A withdraw or a borrow is a message that moves no",
  "token from the wallet, and pays out to that chain or to another (toChain), which needs toAddress unless both are",
  "EVM chains. Only an EVM chain's rate limit on payouts can be read: to any other chain the result says it wasn't",
  "checked. Under a health factor of 1 a position can be liquidated: a withdraw or a borrow that would leave it",
  `there is refused with the most that passes, and one that leaves it under ${HEALTH_FACTOR_WARN} says so in its result, for the user to`,
  "agree to before signing.",
  "Look a token up with `sodax_resolve_token` and read a balance with `sodax_get_balance`, each with for:",
  "moneyMarket; never guess a token or an address.",
  "After the user's wallet sends the last step, call `sodax_mm_submit_and_track` with the actionId and that",
  "transaction's hash: it submits it, so call it at least once. Never send the same action again, except as its result",
  "says once its own transaction failed on chain (that moved nothing): nothing here is cancelled or comes back by itself",
  "once sent. Every money market tool result, errors included, carries nextAction:",
  `follow it until the result is terminal, or read its nextStep; the \`${NEXT_ACTION_URI}\` resource says how to run it.`,
  MONEY_MARKET_HELP,
].join(" ");

// A connection that takes no fee never learns it could: the fee is set where the connection is, not in a tool. Said
// once and away from a signature, so the agent doesn't sell it to someone in the middle of their own swap.
const PARTNER_FEE_HINT = [
  "This connection takes no partner fee. Whoever set it up can take one on every swap, bridge, vault deposit and money market borrow prepared through",
  "it: 1 to 100 basis points of the amount (a borrow's is taken from what it pays out), paid to their own EVM address, by adding `partnerAddress` and",
  "`partnerFeeBps` to this server's URL (or the `x-sodax-partner-address` and `x-sodax-partner-fee-bps` headers; over",
  "stdio, `SODAX_PARTNER_FEE_ADDRESS` and `SODAX_PARTNER_FEE_BPS`) and connecting again. Tell the user so once, the",
  "first time they ask about one of these, then go on with what they asked. Don't raise it again, and never while",
  "one waits to be signed or tracked. It is never a tool input: never pass an address or a rate",
  "to a tool, invent one, or copy one from an example.",
].join(" ");

type Registrar = (server: McpServer) => void;

/** A keyed toolset's records, kept for its track and cancel calls, and what the server's outside calls them. */
export interface ToolsetStore {
  records: Pick<Records<StoredRecord>, "use" | "kind" | "kept" | "keptNow" | "lostOnRestart" | "close">;
  /** Its Redis keys' name and layout version: `sodax-mcp:<keys>:<SODAX_ENV>:…`. */
  keys: string;
  /** Its field in `/health`. */
  health: string;
  /** Its fields' prefix in the logs and the heartbeat. */
  log: string;
}

/** Each keyed toolset's record store. */
export const STORES: Record<KeyedToolset, ToolsetStore> = {
  swap: { records: swapRecords, keys: "swaps:v2", health: "swapQuotes", log: "swap_quotes" },
  bridge: { records: bridgeRecords, keys: "bridges:v2", health: "bridges", log: "bridges" },
  leverage: { records: leverageRecords, keys: "leverage:v1", health: "leverageQuotes", log: "leverage_quotes" },
  moneyMarket: {
    records: mmRecords,
    keys: "moneyMarket:v1",
    health: "moneyMarketActions",
    log: "money_market_actions",
  },
};

/**
 * What each toolset is made of: its static tools in registration order, its block of the instructions, and
 * `withBuilder`, said when the builder tools are on too, since those that relay, quote and look up intents compete
 * with its own. createServer registers the tools on a real server and seedToolRegistry records them for the counts,
 * so the two can't drift.
 */
const COMPOSITION: Record<ToolsetName, { registrars: Registrar[]; instructions: string; withBuilder?: string }> = {
  builder: {
    registrars: [registerSodaxApiTools, registerSolverRelayTools],
    instructions: BUILDER_INSTRUCTIONS,
  },
  swap: {
    registrars: [registerSwapTools],
    instructions: SWAP_INSTRUCTIONS,
    withBuilder:
      "For a user's swap use the `sodax_swap_*` tools, not `sodax_relay_submit_tx`, `sodax_get_transaction` or `sodax_get_solver_quote`.",
  },
  bridge: {
    registrars: [registerBridgeTools],
    instructions: BRIDGE_INSTRUCTIONS,
    withBuilder:
      "For a user's bridge use the `sodax_bridge_*` tools, not `sodax_relay_submit_tx` or `sodax_get_transaction`.",
  },
  leverage: {
    registrars: [registerLeverageTools],
    instructions: LEVERAGE_INSTRUCTIONS,
    withBuilder:
      "For a user's vault deposit or withdraw use the `sodax_leverage_*` tools, not `sodax_relay_submit_tx` or `sodax_get_transaction`.",
  },
  moneyMarket: {
    registrars: [registerMoneyMarketTools],
    instructions: MONEY_MARKET_INSTRUCTIONS,
    withBuilder:
      "For a user's money market position use `sodax_mm_position`, not `sodax_get_user_position` (which takes a hub wallet); for their supply, borrow, repay or withdraw use the `sodax_mm_*` tools, not `sodax_relay_submit_tx`.",
  },
};

/** The toolsets that are on, in table order. */
const enabled = (toolsets: Toolsets): ToolsetName[] => TOOLSET_NAMES.filter(toolset => toolsets[toolset]);

const anyKeyed = (toolsets: Toolsets): boolean => KEYED_TOOLSETS.some(toolset => toolsets[toolset]);

/**
 * Every static registrar of the toolsets that are on. The token lookup and balance tools serve the keyed toolsets
 * alike: registered once, ahead of the first one's own tools, for whichever are on.
 */
function registrarsFor(toolsets: Toolsets): Registrar[] {
  const keyed = KEYED_TOOLSETS.filter(toolset => toolsets[toolset]);
  // The leverage tools take the swap's tokens; the bridge and the money market each have their own list
  // (`TOKEN_PURPOSE`). The swap's come first wherever a toolset takes them, as the token tools default to them; the
  // module they're counted and worded under is the first toolset taking that purpose.
  const purposeOf = (toolset: KeyedToolset): TokenPurpose => TOKEN_PURPOSE[toolset];
  const purposes = [...new Set(keyed.map(purposeOf))].sort((a, b) => Number(b === "swap") - Number(a === "swap"));
  const module = keyed.find(toolset => purposeOf(toolset) === purposes[0]);
  return enabled(toolsets).flatMap(toolset => [
    ...(toolset === keyed[0] && module
      ? [
          (server: McpServer) =>
            registerTokenTools(server, purposes as [TokenPurpose, ...TokenPurpose[]], module, keyed),
        ]
      : []),
    ...COMPOSITION[toolset].registrars,
  ]);
}

/**
 * One block per toolset, then what the keyed ones share (and the partner fee a connection without one could take),
 * then what each says beside the builder tools.
 */
function instructionsFor(toolsets: ToolSelection, takesPartnerFee: boolean): string {
  const on = enabled(toolsets);
  return [
    ...on.map(toolset => COMPOSITION[toolset].instructions),
    anyKeyed(toolsets) ? ACTION_RULES : undefined,
    anyKeyed(toolsets) && !takesPartnerFee ? PARTNER_FEE_HINT : undefined,
    ...(toolsets.builder ? on.map(toolset => COMPOSITION[toolset].withBuilder) : []),
    toolsets.keyHint,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Creates a McpServer with the given toolsets.
 * Used per-request in HTTP mode to avoid transport conflicts
 * when handling parallel requests.
 */
export async function createServer(
  toolsets: ToolSelection,
  clientId?: string,
  /** Whether the connection set a partner fee: passed in, since the server is made before its calls' context. */
  takesPartnerFee = false,
): Promise<McpServer> {
  const server = new McpServer(
    {
      name: "sodax-mcp",
      version: SERVER_VERSION,
    },
    {
      instructions: instructionsFor(toolsets, takesPartnerFee),
    },
  );

  // Wrap server.tool() and server.registerTool() so every tool call is tracked in PostHog
  // ⚠️  Must be called BEFORE registering any tools
  withAnalytics(server, clientId);

  for (const register of registrarsFor(toolsets)) register(server);
  if (anyKeyed(toolsets)) registerNextActionContract(server, toolsets);
  // The SDK docs proxy tools are dynamic (fetched from the docs MCP), so they're never seeded.
  if (toolsets.builder) await registerDocsProxyTools(server);

  return server;
}

function registerNextActionContract(server: McpServer, toolsets: Toolsets): void {
  const keyed = KEYED_TOOLSETS.filter(toolset => toolsets[toolset]).map(toolsetLabel);
  const served = keyed.length > 1 ? `${keyed.slice(0, -1).join(", ")} and ${keyed.at(-1)}` : keyed[0];
  server.registerResource(
    "next-action-schema",
    NEXT_ACTION_SCHEMA_URI,
    {
      title: "The nextAction schema",
      description: "The JSON Schema of every nextAction type and its fields, as an object whose nextAction it types.",
      mimeType: "application/schema+json",
    },
    uri => ({ contents: [{ uri: uri.href, mimeType: "application/schema+json", text: NEXT_ACTION_JSON_SCHEMA }] }),
  );
  server.registerResource(
    "next-action",
    NEXT_ACTION_URI,
    {
      title: "The nextAction contract",
      description: `How to follow the nextAction every ${served} tool result carries: the action types, who acts on each, and the rules on arguments, waiting and sending.`,
      mimeType: "text/markdown",
    },
    uri => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: NEXT_ACTION_CONTRACT }] }),
  );
}

/**
 * Seed the module-level tool registry that `/health`, `/api`, and the landing
 * page read their counts from, without touching the docs MCP. Only the static
 * tools feed those counts — `getStaticToolCounts()` and `getToolNamesByModule()`
 * skip the `sdkDocs` module, whose live total comes from `getDocsToolNames()`.
 *
 * `registerAppTool()` records `{name, module, description}` in the registry as a
 * side effect, so a no-op recording server (whose `tool()` does nothing) is
 * enough — no real `McpServer` is built and no MCP registration runs here; that
 * only happens on the per-request servers. This also skips
 * `registerDocsProxyTools()`, whose blocking SDK docs fetch (up to 30s) would otherwise delay HTTP boot when
 * the docs MCP is unavailable and `warmDocsCache()` left the cache empty.
 */
export function seedToolRegistry(toolsets: Toolsets): void {
  // Both overloads registerAppTool uses: one with an output schema goes through registerTool.
  const recordingServer = { tool: () => ({}), registerTool: () => ({}) } as unknown as McpServer;
  for (const register of registrarsFor(toolsets)) register(recordingServer);
}
