/**
 * What every builder tool answers, called as a client calls it, on a stand-in upstream: each branch of a handler in
 * Markdown and in JSON, each with the SODAX requests it made, then its failure with the upstream down. A refactor of
 * the handlers or their services leaves the snapshot as it is.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureText } from "../services/shared/__fixtures__/catalog.js";
import { clearCache } from "../services/sodaxApi.js";
import { clearSolverCache } from "../services/solver.js";
import { mcpClient } from "./__fixtures__/swapClient.js";

const BUILDER = { builder: true, swap: false, bridge: false, leverage: false, moneyMarket: false };
const DAY = 24 * 60 * 60 * 1000;

const USER = "0x5b38da6a701c568545dcfcb03fcb875f56beddc4";
const TX = `0x${"1234abcd".repeat(8)}`;
const INTENT = `0x${"5678ef90".repeat(8)}`;
// An id the stand-in upstream doesn't know: a 404.
const MISSING = `0x${"0".repeat(64)}`;
const RESERVE = "0x29219dd400f2bf60e5a23d13be72b486d4038894";
const POOL = "0x3d6e4b8c2f1a9e7d5c3b1a0f9e8d7c6b5a493827";
const BTC = "0xeb0393893b5bf98a50073d6740738b08e575058b";
const ETH = "0xaeafa26e43f46cd83efe89b1e57c858eb5685a24";

const USDC = { symbol: "USDC", name: "USD Coin", address: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", decimals: 6 };
const SONIC = { symbol: "S", name: "Sonic", address: "0x0000000000000000000000000000000000000000", decimals: 18 };
const HUB_ASSET = {
  asset: "0xdb7bda65c3a1c51d64dc4444e418684677334109",
  decimal: 6,
  vault: "0xe801ca34e19abcbfea12025378d19c4fbe250131",
};
const INTENT_ROW = { intentHash: INTENT, txHash: TX, chainId: 146, blockNumber: 51234567, open: false };
const FILL = {
  intentHash: INTENT,
  solver: "0x0000000000000000000000000000000000000000",
  inputToken: BTC,
  outputToken: ETH,
  amount: "99800",
  chainId: 146,
  blockNumber: 51234568,
  txHash: TX,
  logIndex: 3,
  timestamp: "2026-11-30T12:00:00Z",
};
const MM_ASSET = { reserveAddress: RESERVE, symbol: "USDC", decimals: 6, supplyApy: "0.042", borrowApy: "0.061" };
const PACKET = {
  src_chain_id: 146,
  src_tx_hash: TX,
  src_address: USER,
  status: "executed",
  dst_chain_id: 23,
  conn_sn: 7,
  dst_address: USER,
  dst_tx_hash: `0x${"9abc".repeat(16)}`,
  signatures: ["0x01"],
  payload: "0x",
};
const DOCS_TOOLS = [
  {
    name: "search_sodax_docs",
    description: "Search the SODAX docs.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "What to look for" } },
      required: ["query"],
    },
  },
  {
    name: "query_docs_filesystem_sodax_docs",
    description: "Read the SODAX docs as files.",
    inputSchema: { type: "object", properties: { command: { type: "string" } } },
  },
  // Not on the allowlist: never proxied.
  { name: "submit_feedback", description: "Send feedback.", inputSchema: { type: "object" } },
];

const status = (code: number, statusText: string, body: unknown) => () =>
  Response.json(body, { status: code, statusText });

/**
 * What the stand-in upstream answers, by path; a POST also by what its body names (the relay's action, the docs
 * server's JSON-RPC method). A function gives its own response; anything missing is a 404.
 */
const UPSTREAM: Record<string, unknown> = {
  "/v1/be/config/spoke/chains": ["sonic", "0xa4b1.arbitrum", "sui", "0x1.icon"],
  "/v1/be/config/swap/tokens": { sonic: [SONIC], "0xa4b1.arbitrum": [USDC] },
  "/v1/be/config/swap/0xa4b1.arbitrum/tokens": [USDC],
  "/v1/be/config/all": { supportedChains: ["sonic", "0xa4b1.arbitrum"], swapTokens: { sonic: [SONIC] } },
  "/v1/be/config/relay/chain-id-map": { sonic: "146", "0xa4b1.arbitrum": "23" },
  "/v1/be/config/spoke/all-chains-configs": JSON.parse(fixtureText("chain-configs.json")),
  "/v1/be/config/hub/assets": { "0xa4b1.arbitrum": { [USDC.address]: HUB_ASSET } },
  "/v1/be/config/hub/0xa4b1.arbitrum/assets": { [USDC.address]: HUB_ASSET },
  "/v1/be/config/money-market/tokens": { "0xa4b1.arbitrum": [USDC] },
  "/v1/be/config/money-market/0xa4b1.arbitrum/tokens": [USDC],
  "/v1/be/config/money-market/reserve-assets": [RESERVE],
  [`/v1/be/intent/tx/${TX}`]: INTENT_ROW,
  [`/v1/be/intent/user/${USER}`]: { items: [INTENT_ROW], total: 1, offset: 0, limit: 20 },
  [`/v1/be/intent/${INTENT}`]: { data: INTENT_ROW },
  "/v1/be/solver/volume": { items: [FILL], hasMore: true, nextCursor: "eyJibG9jayI6NTEyMzQ1Njh9" },
  "/v1/be/solver/volume/stats": { filledCount: 4096 },
  "/v1/be/solver/orderbook": { total: 1, data: [{ ...INTENT_ROW, srcChain: 146, dstChain: 23, deadline: 1764594000 }] },
  [`/v1/be/solver/intents/${INTENT}`]: { intentHash: INTENT, status: "filled", fills: [FILL] },
  "/v1/be/moneymarket/asset/all": [MM_ASSET],
  [`/v1/be/moneymarket/position/${USER}`]: {
    userAddress: USER,
    positions: [{ reserveAddress: RESERVE, symbol: "USDC", supplied: "1000000", borrowed: "0" }],
  },
  [`/v1/be/moneymarket/asset/${RESERVE}`]: MM_ASSET,
  [`/v1/be/moneymarket/asset/${RESERVE}/borrowers`]: { borrowers: [USER], total: 1, offset: 0, limit: 20 },
  [`/v1/be/moneymarket/asset/${RESERVE}/suppliers`]: { suppliers: [USER], total: 21, offset: 20, limit: 20 },
  "/v1/be/moneymarket/borrowers": { borrowers: [USER], total: 1, offset: 0, limit: 20 },
  "/v1/be/partners": { partners: [{ name: "Example Wallet", type: "wallet", chainIds: [146] }] },
  [`/v1/be/partners/${USER}/summary`]: {
    receiver: USER,
    chainId: "146",
    feeByInputToken: { [BTC]: "12" },
    volumeByOutputToken: { [ETH]: "99800" },
  },
  "/v1/be/sodax/supply": { totalSupply: "1500000000", circulatingSupply: "750000000", burned: "1000000" },
  "/v1/be/sodax/total_supply": 1500000000,
  "/v1/be/sodax/circulating_supply": 750000000,
  "/v1/be/amm/nft-positions": {
    items: [{ tokenId: "42", owner: USER, poolId: POOL, liquidity: "1000" }],
    pagination: { offset: 0, limit: 5, total: 1 },
  },
  [`/v1/be/amm/pools/146/${POOL}/candles`]: {
    poolId: POOL,
    chainId: 146,
    interval: "1h",
    from: 1764590400,
    to: 1764594000,
    candles: [{ time: 1764590400, open: "1.00", high: "1.02", low: "0.99", close: "1.01", volume: "5000" }],
  },
  "/v1/swaps/tokens": JSON.parse(fixtureText("swap-tokens.json")),
  "/v1/intent/oracle": [
    { address: BTC, chainId: "146", symbol: "BTC", priceUsd: 91000, decimals: 8, updatedAt: 1764590400 },
    { address: ETH, chainId: "146", symbol: "bnUSD", priceUsd: 1, decimals: 18, updatedAt: 1764590400 },
    { address: USDC.address, chainId: "23", symbol: "USDC", priceUsd: 1, decimals: 6, updatedAt: 1764590400 },
  ],
  "/v1/intent/quote": { quoted_amount: "31415926" },
  "/v1/relay/ submit": { success: true, message: "Transaction submitted" },
  "/v1/relay/ get_transaction_packets": { success: true, data: [PACKET] },
  "/v1/relay/ get_packet": { success: true, data: PACKET },
  "/mcp initialize": { result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } },
  "/mcp notifications/initialized": {},
  "/mcp tools/list": { result: { tools: DOCS_TOOLS } },
  "/mcp tools/call": {
    result: { content: [{ type: "text", text: "## Bridge\n\nThe bridge moves tokens between chains." }] },
  },
};

/** Upstream answers that differ for one call, named in its third column. */
const VARIANTS = {
  "on its last page": { "/v1/be/solver/volume": { items: [FILL], hasMore: false } },
  "with more but no cursor": { "/v1/be/solver/volume": { items: [FILL], hasMore: true } },
  "with a token the quote service doesn't take": {
    "/v1/intent/quote": status(400, "Bad Request", {
      detail: {
        message: `One of the following tokens is not compatible with the quote service: ${USDC.address}, ${ETH}`,
      },
    }),
  },
  "with no route": {
    "/v1/intent/quote": status(400, "Bad Request", {
      detail: { message: `No path was found between ${BTC} and ${ETH}` },
    }),
  },
  "for a transaction the relay doesn't know": {
    "/v1/relay/ get_transaction_packets": status(404, "Not Found", {
      success: false,
      message: "Transaction not found",
    }),
  },
} satisfies Record<string, Record<string, unknown>>;

type Call = [tool: string, args: Record<string, unknown>, variant?: keyof typeof VARIANTS];

const VOLUME = { inputToken: BTC, outputToken: ETH };
const QUOTE = { tokenSrc: BTC, tokenDst: ETH, amount: "99800" };

// Every builder tool, with arguments for each branch of its handler and for every query parameter it sends. A tool's
// first call is also made with the upstream down.
const CALLS: Call[] = [
  ["sodax_get_supported_chains", {}],
  ["sodax_check_chain_support", { chain: "Arbitrum" }],
  ["sodax_check_chain_support", { chain: "ICON" }],
  ["sodax_check_chain_support", { chain: "Narnia" }],
  ["sodax_get_swap_tokens", { chainId: "Arbitrum" }],
  ["sodax_get_swap_tokens", {}],
  ["sodax_get_transaction", { txHash: TX }],
  ["sodax_get_transaction", { txHash: MISSING }],
  ["sodax_get_transaction", { txHash: "not/a/hash" }],
  ["sodax_get_user_transactions", { userAddress: USER }],
  ["sodax_get_user_transactions", { userAddress: USER, limit: 5, offset: 20, fromBlock: 51234560, toBlock: 51234570 }],
  ["sodax_get_volume", VOLUME],
  ["sodax_get_volume", VOLUME, "on its last page"],
  ["sodax_get_volume", VOLUME, "with more but no cursor"],
  [
    "sodax_get_volume",
    {
      ...VOLUME,
      chainId: 146,
      solver: FILL.solver,
      fromBlock: 51234560,
      toBlock: 51234570,
      since: "2025-11-30T00:00:00Z",
      until: "2025-12-01T00:00:00Z",
      fromTs: 1764460800,
      toTs: 1764547200,
      sort: "asc",
      limit: 10,
      includeData: true,
      cursor: "eyJibG9jayI6NTEyMzQ1Njh9",
    },
  ],
  // Which empty filters are sent and which are dropped.
  [
    "sodax_get_volume",
    {
      ...VOLUME,
      chainId: 0,
      solver: "",
      fromBlock: 0,
      toBlock: 0,
      since: "",
      until: "",
      fromTs: 0,
      toTs: 0,
      cursor: "",
    },
  ],
  ["sodax_get_volume_stats", {}],
  ["sodax_get_orderbook", { srcChain: 146, excludeZeroDeadline: false, limit: 10 }],
  [
    "sodax_get_orderbook",
    {
      limit: 10,
      offset: 0,
      srcChain: 146,
      dstChain: 23,
      inputToken: BTC,
      outputToken: ETH,
      creator: USER,
      deadlineBefore: 1764597600,
      deadlineAfter: 1764590400,
      excludeZeroDeadline: true,
    },
  ],
  ["sodax_get_money_market_assets", {}],
  ["sodax_get_user_position", { userAddress: USER }],
  ["sodax_get_user_position", { userAddress: MISSING }],
  ["sodax_get_partners", { chainId: 146 }],
  ["sodax_get_token_supply", {}],
  ["sodax_get_all_config", {}],
  ["sodax_get_relay_chain_id_map", {}],
  ["sodax_get_all_chains_configs", {}],
  ["sodax_get_hub_assets", { chainId: "Arbitrum" }],
  ["sodax_get_hub_assets", {}],
  ["sodax_get_money_market_tokens", { chainId: "Arbitrum" }],
  ["sodax_get_money_market_tokens", {}],
  ["sodax_get_money_market_reserve_assets", {}],
  ["sodax_get_amm_positions", { owner: USER, limit: 5 }],
  ["sodax_get_amm_positions", {}],
  ["sodax_get_amm_positions", { owner: USER, offset: 0, limit: 5 }],
  ["sodax_get_amm_positions", { owner: USER, offset: 5, limit: 5 }],
  ["sodax_get_amm_pool_candles", { chainId: "146", poolId: POOL, interval: "1h", from: 1764590400, to: 1764594000 }],
  ["sodax_get_intent", { intentHash: INTENT }],
  ["sodax_get_intent", { intentHash: MISSING }],
  ["sodax_get_solver_intent", { intentHash: INTENT, includeAll: true }],
  ["sodax_get_solver_intent", { intentHash: MISSING }],
  ["sodax_get_money_market_asset", { reserveAddress: RESERVE }],
  ["sodax_get_money_market_asset", { reserveAddress: MISSING }],
  ["sodax_get_asset_borrowers", { reserveAddress: RESERVE }],
  ["sodax_get_asset_borrowers", { reserveAddress: RESERVE, offset: 20, limit: 10 }],
  ["sodax_get_asset_suppliers", { reserveAddress: RESERVE, offset: 20 }],
  ["sodax_get_all_borrowers", {}],
  ["sodax_get_all_borrowers", { offset: 20, limit: 10 }],
  ["sodax_get_partner_summary", { receiver: USER, chainId: "146" }],
  ["sodax_get_partner_summary", { receiver: MISSING }],
  ["sodax_get_total_supply", {}],
  ["sodax_get_circulating_supply", {}],
  ["sodax_refresh_cache", {}],
  ["sodax_get_solver_oracle", {}],
  ["sodax_get_solver_oracle", { chainId: "146", symbol: "bnusd" }],
  ["sodax_get_solver_quote", QUOTE],
  ["sodax_get_solver_quote", QUOTE, "with a token the quote service doesn't take"],
  ["sodax_get_solver_quote", QUOTE, "with no route"],
  ["sodax_relay_submit_tx", { chainId: "146", txHash: TX }],
  [
    "sodax_relay_submit_tx",
    { chainId: "1", txHash: TX, data: { address: "SoDAX11111111111111111111111111111111111111", payload: "0x01" } },
  ],
  ["sodax_relay_get_transaction_packets", { chainId: "146", txHash: TX }],
  ["sodax_relay_get_transaction_packets", { chainId: "146", txHash: TX }, "for a transaction the relay doesn't know"],
  ["sodax_relay_get_packet", { chainId: "146", txHash: TX, connSn: "7" }],
  ["docs_health", {}],
  ["docs_refresh", {}],
  ["docs_list_tools", {}],
  ["docs_search_sodax_docs", { query: "bridge" }],
  ["docs_query_docs_filesystem_sodax_docs", { command: "ls /" }],
];

const title = ([tool, args, variant]: Call) => [tool, JSON.stringify(args), variant].filter(Boolean).join(" ");

/** A result as a client over stdio or HTTP gets it: JSON drops the fields left undefined. */
const wire = (result: unknown) => JSON.parse(JSON.stringify(result));

let down = false;
let served: Record<string, unknown> = {};
let requests: string[] = [];

async function upstream(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const body = typeof init?.body === "string" ? init.body : undefined;
  // SODAX's routes only: the docs server is a third party's, and its JSON-RPC ids are the clock.
  if (url.pathname !== "/mcp") requests.push([init?.method ?? "GET", url.href, body].filter(Boolean).join(" "));
  if (down) return status(503, "Service Unavailable", { message: "Service temporarily unavailable" })();
  const { action, method } = body ? JSON.parse(body) : {};
  const key = [url.pathname, action ?? method].filter(Boolean).join(" ");
  const answer = key in served ? served[key] : UPSTREAM[key];
  if (answer === undefined) return new Response("Not Found", { status: 404, statusText: "Not Found" });
  return typeof answer === "function" ? (answer as () => Response)() : Response.json(answer);
}

/** A tool's answer in Markdown, the default, and in JSON where it takes a format. */
async function answers(tool: string, args: Record<string, unknown>) {
  const client = await mcpClient(BUILDER);
  try {
    const { tools } = await client.listTools();
    const takesFormat = "format" in (tools.find(listed => listed.name === tool)?.inputSchema.properties ?? {});
    const markdown = await withRequests(client, tool, args);
    // A cached read sends nothing the second time.
    const json = takesFormat ? await withRequests(client, tool, { ...args, format: "json" }) : undefined;
    return { markdown, json };
  } finally {
    await client.close();
  }
}

/** One call's result, with the SODAX requests it made. */
async function withRequests(client: Client, tool: string, args: Record<string, unknown>) {
  requests = [];
  const result = wire(await client.callTool({ name: tool, arguments: args }));
  // Concurrent requests go in any order.
  return { requests: requests.sort(), result };
}

/** A tool's answer once its upstream went down, a day after the server came up: every cache has expired. */
async function failure(tool: string, args: Record<string, unknown>) {
  const client = await mcpClient(BUILDER);
  try {
    vi.setSystemTime(Date.now() + DAY);
    down = true;
    return wire(await client.callTool({ name: tool, arguments: args }));
  } finally {
    await client.close();
  }
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T00:00:00Z") });
});

afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  // A day on: every cache, back-off and once-a-minute window has passed, so each test reads its upstream afresh.
  vi.setSystemTime(Date.now() + DAY);
  // What sodax_refresh_cache counts.
  clearCache();
  clearSolverCache();
  down = false;
  served = {};
  vi.spyOn(globalThis, "fetch").mockImplementation(upstream);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the builder tools", () => {
  it("each have a call here", async () => {
    const client = await mcpClient(BUILDER);
    const { tools } = await client.listTools();
    await client.close();
    expect(tools.map(tool => tool.name).sort()).toEqual([...new Set(CALLS.map(([tool]) => tool))].sort());
  });

  it.each(CALLS.map(call => [title(call), call] as const))("answer %s", async (_, [tool, args, variant]) => {
    served = variant ? VARIANTS[variant] : {};
    expect(await answers(tool, args)).toMatchSnapshot();
  });

  // The table's sodax_refresh_cache runs on empty caches; here reads fill both caches first.
  it("count what sodax_refresh_cache clears", async () => {
    const client = await mcpClient(BUILDER);
    try {
      for (const name of ["sodax_get_supported_chains", "sodax_get_volume_stats", "sodax_get_solver_oracle"]) {
        await client.callTool({ name, arguments: {} });
      }
      expect(wire(await client.callTool({ name: "sodax_refresh_cache", arguments: {} }))).toMatchSnapshot();
    } finally {
      await client.close();
    }
  });

  // The table clears every cache between tests; here one connection keeps them, so a cached read must answer only
  // the arguments it was read for.
  it("keep cached answers apart by their arguments", async () => {
    const sequence: Call[] = [
      ["sodax_get_swap_tokens", { chainId: "Arbitrum" }],
      ["sodax_get_swap_tokens", {}],
      ["sodax_get_hub_assets", { chainId: "Arbitrum" }],
      ["sodax_get_hub_assets", {}],
      ["sodax_get_money_market_tokens", { chainId: "Arbitrum" }],
      ["sodax_get_money_market_tokens", {}],
      ["sodax_get_partners", { chainId: 146 }],
      ["sodax_get_partners", {}],
      ["sodax_get_volume", { ...VOLUME, chainId: 146 }],
      ["sodax_get_volume", VOLUME],
    ];
    const client = await mcpClient(BUILDER);
    try {
      const seen = [];
      for (const call of sequence) seen.push({ call: title(call), ...(await withRequests(client, call[0], call[1])) });
      expect(seen).toMatchSnapshot();
    } finally {
      await client.close();
    }
  });

  // An empty chain list is not cached, so it doesn't refuse every chain until the cache expires.
  it("read the chains again after an empty list", async () => {
    let asked = 0;
    const chains = UPSTREAM["/v1/be/config/spoke/chains"];
    served = { "/v1/be/config/spoke/chains": () => Response.json(asked++ === 0 ? [] : chains) };
    const client = await mcpClient(BUILDER);
    try {
      const empty = await withRequests(client, "sodax_check_chain_support", { chain: "Arbitrum" });
      const listed = await withRequests(client, "sodax_check_chain_support", { chain: "Arbitrum" });
      expect({ empty, listed }).toMatchSnapshot();
    } finally {
      await client.close();
    }
  });

  const firsts = CALLS.filter(([tool], i) => CALLS.findIndex(([other]) => other === tool) === i);
  it.each(firsts)("fail %s with the upstream down", async (tool, args) => {
    expect(await failure(tool, args)).toMatchSnapshot();
  });
});
