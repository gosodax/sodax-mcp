import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCache } from "../services/sodaxApi.js";
import { clearSolverCache } from "../services/solver.js";
import { mcpClient } from "./__fixtures__/swapClient.js";

type FetchSpy = MockInstance<typeof fetch>;

let fetchSpy: FetchSpy;

const USDC = "0x29219dd400f2Bf60E5a23d13Be72B486D4038894";
const BNUSD = "0x50c42dEAcD8Fc9773493ED674b675bE577f2634b";
const POOL = `0x${"3d6e4b8c".repeat(8)}`;
const CHAINS = ["sonic", "0x2105.base", "0xa4b1.arbitrum", "0x1.icon"];

/** A stand-in SODAX API: the live chain keys, the relay, and each other route's body by its path's end. */
function stubApi(bodies: Record<string, unknown> = {}, chains: string[] | null = CHAINS) {
  fetchSpy.mockImplementation(async input => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith("/config/spoke/chains")) {
      return chains ? Response.json(chains) : new Response("down", { status: 503 });
    }
    if (pathname.endsWith("/relay/")) return Response.json({ success: true, data: { conn_sn: "7" } });
    const body = Object.entries(bodies).find(([path]) => pathname.endsWith(path))?.[1];
    return body === undefined ? new Response("not found", { status: 404 }) : Response.json(body);
  });
}

const apiPaths = () => fetchSpy.mock.calls.map(([input]) => new URL(String(input)).pathname);
const relayParams = () =>
  fetchSpy.mock.calls
    .filter(([input]) => String(input).endsWith("/relay/"))
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)).params);

async function call(name: string, args: Record<string, unknown>) {
  const client = await mcpClient({ builder: true, swap: false, bridge: false, leverage: false, moneyMarket: false });
  try {
    const result = await client.callTool({ name, arguments: args });
    const [first] = result.content as { text: string }[];
    return { isError: result.isError === true, text: first?.text ?? "" };
  } finally {
    await client.close();
  }
}

beforeEach(() => {
  clearCache();
  clearSolverCache();
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => {
  fetchSpy.mockRestore();
});

describe("a chain key argument", () => {
  it("takes the chain's name, as sodax_check_chain_support does", async () => {
    stubApi({ "/config/swap/0x2105.base/tokens": [{ symbol: "USDC" }] });
    const { isError, text } = await call("sodax_get_swap_tokens", { chainId: "Base" });
    expect(isError).toBe(false);
    expect(text).toMatch(/^## Swap Tokens on 0x2105\.base\n/);
    expect(apiPaths().some(path => path.endsWith("/config/swap/0x2105.base/tokens"))).toBe(true);
  });

  it("takes an EVM chain id, from the SDK's chain config", async () => {
    stubApi({ "/config/swap/0x2105.base/tokens": [{ symbol: "USDC" }] });
    expect((await call("sodax_get_swap_tokens", { chainId: "8453" })).text).toMatch(
      /^## Swap Tokens on 0x2105\.base\n/,
    );
  });

  it("refuses 1, Ethereum's EVM id and Solana's relay id, naming both keys and asking for nothing", async () => {
    stubApi();
    const { isError, text } = await call("sodax_get_swap_tokens", { chainId: "1" });
    expect(isError).toBe(true);
    expect(text).toContain("Pass the chain key: ethereum or solana.");
    expect(apiPaths().some(path => path.includes("/config/swap/"))).toBe(false);
  });

  it("resolves a name through the SDK's chains when the chain list can't be read", async () => {
    stubApi({ "/config/swap/0x2105.base/tokens": [] }, null);
    const { isError } = await call("sodax_get_swap_tokens", { chainId: "Base" });
    expect(isError).toBe(false);
    expect(apiPaths().some(path => path.endsWith("/config/swap/0x2105.base/tokens"))).toBe(true);
  });

  it("doesn't wait on the chain list for an SDK chain key", async () => {
    stubApi({ "/config/swap/sonic/tokens": [] });
    await call("sodax_get_swap_tokens", { chainId: "sonic" });
    expect(apiPaths().some(path => path.endsWith("/config/spoke/chains"))).toBe(false);
  });

  it("refuses a chain no key matches, naming the keys but not ICON's, before asking for anything else", async () => {
    stubApi();
    const { isError, text } = await call("sodax_get_hub_assets", { chainId: "Narnia" });
    expect(isError).toBe(true);
    expect(text).toContain("Pass one of these chain keys: sonic, 0x2105.base, 0xa4b1.arbitrum");
    expect(text).not.toContain("icon");
    expect(apiPaths()).toEqual([expect.stringMatching(/\/config\/spoke\/chains$/)]);
  });

  it("keeps an exact key, even when another key ends in it", async () => {
    stubApi({ "/config/swap/sonic/tokens": [] }, ["0x92.sonic", "sonic"]);
    await call("sodax_get_swap_tokens", { chainId: "sonic" });
    expect(apiPaths().some(path => path.endsWith("/config/swap/sonic/tokens"))).toBe(true);
  });

  it("passes a value the SDK doesn't know on as given when the chain list can't be read", async () => {
    stubApi({ "/config/swap/newchain/tokens": [] }, null);
    const { isError } = await call("sodax_get_swap_tokens", { chainId: "newchain" });
    expect(isError).toBe(false);
    expect(apiPaths().some(path => path.endsWith("/config/swap/newchain/tokens"))).toBe(true);
  });

  // The API parses the candles route's chain as an integer.
  it("takes a pool's numeric chain id for its candles, and refuses a name", async () => {
    stubApi({ [`/amm/pools/146/${POOL}/candles`]: [] });
    const args = { poolId: POOL, interval: "1h", from: 1, to: 2 };
    expect((await call("sodax_get_amm_pool_candles", { ...args, chainId: "146" })).isError).toBe(false);
    const named = await call("sodax_get_amm_pool_candles", { ...args, chainId: "Sonic" });
    expect(named.isError).toBe(true);
    expect(named.text).toContain("'146' for Sonic");
    expect(apiPaths().filter(path => path.includes("/amm/"))).toHaveLength(1);
  });

  it("sends a zero candle bound rather than dropping it", async () => {
    stubApi({ [`/amm/pools/146/${POOL}/candles`]: [] });
    await call("sodax_get_amm_pool_candles", { chainId: "146", poolId: POOL, interval: "1h", from: 0, to: 2 });
    const url = fetchSpy.mock.calls.map(([input]) => new URL(String(input))).find(u => u.pathname.endsWith("/candles"));
    expect(url?.searchParams.get("from")).toBe("0");
  });
});

describe("format json", () => {
  it("is the data alone, so it parses", async () => {
    const tokens = [{ symbol: "USDC", address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" }];
    stubApi({ "/config/swap/0x2105.base/tokens": tokens });
    const { text } = await call("sodax_get_swap_tokens", { chainId: "0x2105.base", format: "json" });
    expect(JSON.parse(text)).toEqual(tokens);
  });

  it("answers a lookup that found nothing with null, and the sentence in Markdown", async () => {
    stubApi();
    const json = await call("sodax_get_transaction", { txHash: "0xabc", format: "json" });
    expect(JSON.parse(json.text)).toBeNull();
    const markdown = await call("sodax_get_transaction", { txHash: "0xabc" });
    expect(markdown.text).toBe("Transaction not found: 0xabc");
  });

  // The next page needs the cursor as is: JSON keeps it, and Markdown no longer cuts it short.
  it("keeps the volume's cursor whole, in both formats", async () => {
    const cursor = `c${"x".repeat(60)}`;
    stubApi({ "/solver/volume": { items: [], hasMore: true, nextCursor: cursor } });
    const pair = { inputToken: USDC, outputToken: BNUSD };
    const json = await call("sodax_get_volume", { ...pair, format: "json" });
    expect(JSON.parse(json.text)).toEqual({ items: [], hasMore: true, nextCursor: cursor });
    const markdown = await call("sodax_get_volume", pair);
    expect(markdown.text).toContain(`Use cursor: \`${cursor}\``);
  });

  it("doesn't call a page the last when the API says there's more but gives no cursor", async () => {
    stubApi({ "/solver/volume": { items: [], hasMore: true } });
    const { text } = await call("sodax_get_volume", { inputToken: USDC, outputToken: BNUSD });
    expect(text).not.toContain("No more results");
    expect(text).toContain("no cursor");
  });

  it("caches a volume page per filter set, not per token pair", async () => {
    stubApi({ "/solver/volume": { items: [], hasMore: false } });
    const pair = { inputToken: USDC, outputToken: BNUSD };
    await call("sodax_get_volume", { ...pair, sort: "desc" });
    await call("sodax_get_volume", { ...pair, sort: "asc" });
    expect(apiPaths().filter(path => path.endsWith("/solver/volume"))).toHaveLength(2);
  });

  it("sends a zero block bound or chain id rather than dropping it", async () => {
    stubApi({ "/solver/volume": { items: [], hasMore: false } });
    await call("sodax_get_volume", { inputToken: USDC, outputToken: BNUSD, fromBlock: 0, toBlock: 0, chainId: 0 });
    const url = fetchSpy.mock.calls.map(([input]) => new URL(String(input))).find(u => u.pathname.endsWith("/volume"));
    expect(url && Object.fromEntries(url.searchParams)).toMatchObject({ fromBlock: "0", toBlock: "0", chainId: "0" });
  });
});

describe("the relay tools' arguments", () => {
  it("refuses a packet lookup without its connSn, rather than ask for conn_sn 'undefined'", async () => {
    stubApi();
    const { isError } = await call("sodax_relay_get_packet", { chainId: "146", txHash: "0xabc" });
    expect(isError).toBe(true);
    expect(relayParams()).toEqual([]);
  });

  it("takes connSn as a number or a string of digits, and sends it as a string", async () => {
    stubApi();
    await call("sodax_relay_get_packet", { chainId: "146", txHash: "0xabc", connSn: 7 });
    await call("sodax_relay_get_packet", { chainId: "146", txHash: "0xabc", connSn: "8" });
    expect(relayParams().map(params => params.conn_sn)).toEqual(["7", "8"]);
  });

  it.each([
    { connSn: "seven" },
    { connSn: -1 },
    { connSn: 1.5 },
    { connSn: 1e21 },
    { connSn: 2 ** 53 + 2 },
    { connSn: "1".repeat(21) },
  ])("refuses connSn %o", async ({ connSn }) => {
    stubApi();
    const { isError } = await call("sodax_relay_get_packet", { chainId: "146", txHash: "0xabc", connSn });
    expect(isError).toBe(true);
    expect(relayParams()).toEqual([]);
  });

  it("takes a relay chain id as a packet's number, and drops leading zeros", async () => {
    stubApi();
    await call("sodax_relay_get_packet", { chainId: 146, txHash: "0xabc", connSn: "7" });
    await call("sodax_relay_get_packet", { chainId: "0146", txHash: "0xabc", connSn: "7" });
    expect(relayParams().map(params => params.chain_id)).toEqual(["146", "146"]);
  });

  it("reads an empty oracle chainId as no filter", async () => {
    stubApi({ "/oracle": [{ chainId: "146", symbol: "S", address: "0x1", price: "1" }] });
    const { isError, text } = await call("sodax_get_solver_oracle", { chainId: "", symbol: "S" });
    expect(isError).toBe(false);
    expect(text).toContain("1 of 1 prices for S");
  });

  it("filters the oracle by a relay chain id written with leading zeros", async () => {
    stubApi({ "/oracle": [{ chainId: "146", symbol: "S", address: "0x1", price: "1" }] });
    const { text } = await call("sodax_get_solver_oracle", { chainId: "0146" });
    expect(text).toContain("1 of 1 prices on chain 146");
  });

  it("refuses a chain name where a relay chain id goes, pointing to the id map", async () => {
    stubApi();
    const { isError, text } = await call("sodax_relay_get_transaction_packets", { chainId: "Sonic", txHash: "0xabc" });
    expect(isError).toBe(true);
    expect(text).toContain("sodax_get_relay_chain_id_map");
    expect(relayParams()).toEqual([]);
  });
});

describe("an address the API matches letter for letter", () => {
  const lower = (address: string) => address.toLowerCase();
  const upper = (address: string) => `0x${address.slice(2).toUpperCase()}`;
  const bodies = { "/solver/volume": { items: [], nextCursor: null, hasMore: false }, "/summary": { volume: "1" } };
  const volumeQuery = () => {
    const url = fetchSpy.mock.calls.map(([input]) => new URL(String(input))).find(u => u.pathname.endsWith("/volume"));
    return Object.fromEntries(url?.searchParams ?? []);
  };

  it.each([
    ["checksummed", (address: string) => address],
    ["lower case", lower],
    ["upper case", upper],
  ])("reaches sodax_get_volume checksummed from %s", async (_case, spell) => {
    stubApi(bodies);
    const args = { inputToken: spell(USDC), outputToken: spell(BNUSD), solver: spell(USDC) };
    expect((await call("sodax_get_volume", args)).isError).toBe(false);
    expect(volumeQuery()).toMatchObject({ inputToken: USDC, outputToken: BNUSD, solver: USDC });
  });

  it.each([
    ["checksummed", (address: string) => address],
    ["lower case", lower],
    ["upper case", upper],
  ])("reaches sodax_get_partner_summary checksummed from %s", async (_case, spell) => {
    stubApi(bodies);
    expect((await call("sodax_get_partner_summary", { receiver: spell(USDC) })).isError).toBe(false);
    expect(apiPaths().some(path => path.endsWith(`/partners/${USDC}/summary`))).toBe(true);
  });

  const ADDRESS_INPUTS: [tool: string, input: string, others?: Record<string, string>][] = [
    ["sodax_get_volume", "inputToken", { outputToken: BNUSD }],
    ["sodax_get_volume", "outputToken", { inputToken: BNUSD }],
    ["sodax_get_volume", "solver", { inputToken: USDC, outputToken: BNUSD }],
    ["sodax_get_partner_summary", "receiver"],
    ["sodax_get_orderbook", "inputToken"],
    ["sodax_get_orderbook", "outputToken"],
    ["sodax_get_orderbook", "creator"],
    ["sodax_get_user_transactions", "userAddress"],
    ["sodax_get_user_position", "userAddress"],
    ["sodax_get_amm_positions", "owner"],
    ["sodax_get_money_market_asset", "reserveAddress"],
    ["sodax_get_asset_borrowers", "reserveAddress"],
    ["sodax_get_asset_suppliers", "reserveAddress"],
  ];

  // Sent on, either answers "nothing found" or an error that doesn't name the input.
  it.each(ADDRESS_INPUTS)(
    "%s refuses a mistyped or non-EVM %s and asks the API nothing",
    async (tool, input, others) => {
      stubApi(bodies);
      for (const address of [USDC.replace("Bf", "bf"), "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"]) {
        const { isError, text } = await call(tool, { ...others, [input]: address });
        expect(isError).toBe(true);
        expect(text).toContain("Not an EVM address");
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it.each(ADDRESS_INPUTS)("%s takes %s in upper case", async (tool, input, others) => {
    stubApi(bodies);
    await call(tool, { ...others, [input]: upper(USDC) });
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes(USDC))).toBe(true);
  });

  it("takes a blank solver as none", async () => {
    stubApi(bodies);
    const { isError } = await call("sodax_get_volume", { inputToken: USDC, outputToken: BNUSD, solver: "" });
    expect(isError).toBe(false);
    expect(volumeQuery()).not.toHaveProperty("solver");
  });
});

describe("a 32-byte id, which the API and the relay match in lower case", () => {
  const ID = `0x${"5678ef90".repeat(8)}`;
  const UPPER = `0x${ID.slice(2).toUpperCase()}`;
  const candles = { chainId: "146", interval: "1h", from: 1, to: 2 };

  it.each([
    ["sodax_get_solver_intent", { intentHash: UPPER }, `/solver/intents/${ID}`],
    ["sodax_get_amm_pool_candles", { ...candles, poolId: UPPER }, `/amm/pools/146/${ID}/candles`],
  ])("reaches %s in lower case", async (tool, args, route) => {
    stubApi({ [route]: [] });
    expect((await call(tool, args)).isError).toBe(false);
    expect(apiPaths().some(path => path.endsWith(route))).toBe(true);
  });

  // An AMM position's own pool id is a decimal number, not this one.
  it.each([
    ["sodax_get_solver_intent", { intentHash: ID.slice(0, -1) }],
    [
      "sodax_get_amm_pool_candles",
      { ...candles, poolId: "335506876038334850249613728748319232225882057039763816426886" },
    ],
  ])("%s refuses another kind of id and asks the API nothing", async (tool, args) => {
    stubApi();
    const { isError, text } = await call(tool, args);
    expect(isError).toBe(true);
    expect(text).toContain("0x and 64 hex digits");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  const SOLANA_TX = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
  it.each([
    ["an upper-case hash in lower case", UPPER, ID],
    ["another chain's hash as it is", SOLANA_TX, SOLANA_TX],
  ])("hands the relay %s", async (_what, txHash, sent) => {
    stubApi();
    await call("sodax_relay_get_transaction_packets", { chainId: "146", txHash });
    await call("sodax_relay_get_packet", { chainId: "146", txHash, connSn: "1" });
    await call("sodax_relay_submit_tx", { chainId: "146", txHash });
    expect(relayParams().map(params => params.tx_hash)).toEqual([sent, sent, sent]);
  });
});
