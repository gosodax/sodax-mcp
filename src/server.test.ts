import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, seedToolRegistry } from "./server.js";
import { logger } from "./services/logger.js";
import { type ToolSelection, type Toolsets, describeProfiles, selectToolsets } from "./services/profiles.js";
import { TOOLSET_NAMES, perToolset, readSwitches } from "./services/toolsets.js";

// With the docs MCP unreachable only the docs meta-tools register, so the list is stable.
beforeEach(() => {
  // What fetch rejects with when the network is down.
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A client connected in memory to a server with these toolsets. */
async function connect(toolsets: ToolSelection, takesPartnerFee = false): Promise<Client> {
  const server = await createServer(toolsets, undefined, takesPartnerFee);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

/** The fields of each "Tool call" record the spy saw. */
const toolCalls = (info: MockInstance) =>
  info.mock.calls.filter(([, msg]) => msg === "Tool call").map(([fields]) => fields);

async function toolList(toolsets: Toolsets) {
  const client = await connect(toolsets);
  // A server with no tools declares no tools capability, and tools/list then fails.
  const tools = client.getServerCapabilities()?.tools ? (await client.listTools()).tools : [];
  await client.close();
  return tools;
}

describe("a call the SDK refuses before any handler runs", () => {
  it("gets a Tool call record: an unknown tool as other, invalid arguments under the tool's name", async () => {
    const info = vi.spyOn(logger, "info");
    const client = await connect({ builder: true, swap: false, bridge: false, leverage: false, moneyMarket: false });
    expect((await client.callTool({ name: "sodax_nope", arguments: {} })).isError).toBe(true);
    expect((await client.callTool({ name: "sodax_get_intent", arguments: {} })).isError).toBe(true);
    await client.close();
    const records = toolCalls(info);
    expect(records).toContainEqual(
      expect.objectContaining({ "gen_ai.tool.name": "other", "tool.outcome": "error", "error.type": "TOOL_NOT_FOUND" }),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        "gen_ai.tool.name": "sodax_get_intent",
        "tool.outcome": "error",
        "error.type": "INVALID_ARGUMENTS",
      }),
    );
    expect(JSON.stringify(records)).not.toContain("sodax_nope");
  });

  it("leaves a tool's own error result to the tool's record: one record, not two, naming the cause", async () => {
    const info = vi.spyOn(logger, "info");
    const warn = vi.spyOn(logger, "warn");
    const client = await connect({ builder: true, swap: false, bridge: false, leverage: false, moneyMarket: false });
    // The data API is offline here, so the handler runs and returns its failure as isError.
    const result = await client.callTool({
      name: "sodax_get_intent",
      arguments: { intentHash: `0x${"ab".repeat(32)}` },
    });
    await client.close();
    expect(result.isError).toBe(true);
    // SODAX's side, not the caller's: a warning.
    expect(toolCalls(info)).toEqual([]);
    expect(toolCalls(warn)).toEqual([
      expect.objectContaining({
        "gen_ai.tool.name": "sodax_get_intent",
        "tool.outcome": "error",
        "error.type": "UPSTREAM_UNREACHABLE",
      }),
    ]);
  });

  it("names a swap tool called on a connection without a key", async () => {
    seedToolRegistry({ builder: true, swap: true, bridge: false, leverage: false, moneyMarket: false });
    const info = vi.spyOn(logger, "info");
    const client = await connect({ builder: true, swap: false, bridge: false, leverage: false, moneyMarket: false });
    expect((await client.callTool({ name: "sodax_swap_submit_and_track", arguments: {} })).isError).toBe(true);
    await client.close();
    expect(toolCalls(info)).toContainEqual(
      expect.objectContaining({ "gen_ai.tool.name": "sodax_swap_submit_and_track", "error.type": "TOOL_NOT_FOUND" }),
    );
  });
});

describe("builder tools", () => {
  // Recorded before profiles existed: names, descriptions, schemas and annotations must not change.
  it("match the recorded list", async () => {
    const tools = await toolList({ builder: true, swap: false, bridge: false, leverage: false, moneyMarket: false });
    await expect(JSON.stringify(tools, null, 2)).toMatchFileSnapshot("__snapshots__/builder-tools.json");
  });

  it("never reach a swap-only connection", async () => {
    const builder = (
      await toolList({ builder: true, swap: false, bridge: false, leverage: false, moneyMarket: false })
    ).map(tool => tool.name);
    const swapOnly = (
      await toolList({ builder: false, swap: true, bridge: false, leverage: false, moneyMarket: false })
    ).map(tool => tool.name);
    expect(swapOnly.filter(name => builder.includes(name))).toEqual([]);
  });

  it("come with the swap tools on a connection that gets both", async () => {
    const builder = (
      await toolList({ builder: true, swap: false, bridge: false, leverage: false, moneyMarket: false })
    ).map(tool => tool.name);
    const swapOnly = (
      await toolList({ builder: false, swap: true, bridge: false, leverage: false, moneyMarket: false })
    ).map(tool => tool.name);
    const both = (
      await toolList({ builder: true, swap: true, bridge: false, leverage: false, moneyMarket: false })
    ).map(tool => tool.name);
    expect(swapOnly.length).toBeGreaterThan(0);
    expect(both.sort()).toEqual([...builder, ...swapOnly].sort());
  });
});

describe("the nextAction contract", () => {
  it("is a resource on a connection with swap or bridge tools, one copy with the README's", async () => {
    for (const toolsets of [
      { builder: false, swap: true, bridge: false, leverage: false, moneyMarket: false },
      { builder: false, swap: false, bridge: true, leverage: false, moneyMarket: false },
    ]) {
      const client = await connect(toolsets);
      const { resources } = await client.listResources();
      expect(resources.map(resource => resource.uri)).toEqual(["sodax://next-action/schema", "sodax://next-action"]);
      const { contents } = await client.readResource({ uri: "sodax://next-action" });
      const schema = await client.readResource({ uri: "sodax://next-action/schema" });
      await client.close();
      const [served] = schema.contents;
      expect(served).toMatchObject({ mimeType: "application/schema+json" });
      // The schema of a result's nextAction: every action type's shape, from the schema the decisions are tested on.
      const json = JSON.parse(String(served && "text" in served ? served.text : ""));
      expect(json.properties.nextAction.anyOf).toHaveLength(4);
      expect(contents).toEqual([
        {
          uri: "sodax://next-action",
          mimeType: "text/markdown",
          text: readFileSync("src/public/next-action.md", "utf8"),
        },
      ]);
    }
    expect(readFileSync("README.md", "utf8")).toContain("(src/public/next-action.md)");
  });

  it.each([
    [
      { builder: false, swap: true, bridge: true, leverage: false, moneyMarket: false },
      "every swap and bridge tool result",
    ],
    [{ builder: false, swap: false, bridge: false, leverage: true, moneyMarket: false }, "every leverage tool result"],
    [
      { builder: true, swap: true, bridge: true, leverage: true, moneyMarket: true },
      "every swap, bridge, leverage and money market tool result",
    ],
  ])("is described by the toolsets its connection serves: %o", async (toolsets, said) => {
    const client = await connect(toolsets);
    const { resources } = await client.listResources();
    await client.close();
    expect(resources.find(resource => resource.uri === "sodax://next-action")?.description).toContain(said);
  });

  it("isn't served without the swap or bridge tools", async () => {
    const client = await connect({ builder: true, swap: false, bridge: false, leverage: false, moneyMarket: false });
    expect(client.getServerCapabilities()?.resources).toBeUndefined();
    await client.close();
  });
});

describe("instructions", () => {
  async function instructions(toolsets: ToolSelection, takesPartnerFee = false): Promise<string> {
    const client = await connect(toolsets, takesPartnerFee);
    const text = client.getInstructions() ?? "";
    await client.close();
    return text;
  }

  it("name only tools the connection has", async () => {
    const builder = await instructions({
      builder: true,
      swap: false,
      bridge: false,
      leverage: false,
      moneyMarket: false,
    });
    const swap = await instructions({ builder: false, swap: true, bridge: false, leverage: false, moneyMarket: false });
    expect(builder).toContain("sodax_check_chain_support");
    expect(builder).not.toContain("sodax_resolve_token");
    expect(swap).toContain("sodax_resolve_token");
    expect(swap).toContain("sodax_swap_submit_and_track");
    expect(swap).toContain("sodax_swap_cancel");
    expect(swap).toContain("To show or watch a price, call `sodax_swap_price`");
    expect(swap).toContain("carries nextAction: follow it until the result is terminal");
    expect(swap).toContain("before preparing, make sure a wallet tool can sign and send them");
    // Said once, with both swap and bridge on.
    const both = await instructions({ builder: false, swap: true, bridge: true, leverage: false, moneyMarket: false });
    expect(both.split("make sure a wallet tool").length).toBe(2);
    expect(swap).not.toContain("sodax_check_chain_support");
    expect(swap).not.toContain("sodax_relay_submit_tx");
    expect(await instructions({ builder: true, swap: true, bridge: false, leverage: false, moneyMarket: false })).toBe(
      `${builder}\n\n${swap}\n\nFor a user's swap use the \`sodax_swap_*\` tools, not \`sodax_relay_submit_tx\`, \`sodax_get_transaction\` or \`sodax_get_solver_quote\`.`,
    );
  });

  // Each of the 32 connections: every tool its instructions or tool list name is one it serves; a family
  // (`sodax_swap_*`), one it serves some of.
  const CONNECTIONS = Array.from({ length: 2 ** TOOLSET_NAMES.length }, (_, bits) => {
    const toolsets = perToolset(toolset => ((bits >> TOOLSET_NAMES.indexOf(toolset)) & 1) === 1);
    return [TOOLSET_NAMES.filter(toolset => toolsets[toolset]).join(" + ") || "nothing", toolsets] as const;
  });
  it.each(CONNECTIONS)("on %s, name only tools the connection serves, as its tool list does", async (_on, toolsets) => {
    const client = await connect(toolsets);
    const tools = client.getServerCapabilities()?.tools ? (await client.listTools()).tools : [];
    const text = `${client.getInstructions() ?? ""} ${JSON.stringify(tools)}`;
    await client.close();
    const served = tools.map(tool => tool.name);
    const isServed = (name: string) =>
      name.endsWith("*") ? served.some(tool => tool.startsWith(name.slice(0, -1))) : served.includes(name);
    expect([...new Set(text.match(/\b(?:sodax|docs)_[a-z_]*\*?/g))].filter(name => !isServed(name))).toEqual([]);
  });

  it("send a builder connection's money market questions to the money market tools", async () => {
    const both = await instructions({ builder: true, swap: false, bridge: false, leverage: false, moneyMarket: true });
    expect(both).toContain("use `sodax_mm_position`, not `sodax_get_user_position` (which takes a hub wallet)");
    expect(both).toContain("use the `sodax_mm_*` tools, not `sodax_relay_submit_tx`");
    // The one resend is the one a result offers, once its own transaction failed on chain.
    expect(both.replace(/\s+/g, " ")).toContain(
      "Never send the same action again, except as its result says once its own transaction failed on chain",
    );
  });

  it("tell a builder connection to ask about a partner fee and never to set one unasked", async () => {
    const builder = await instructions({
      builder: true,
      swap: false,
      bridge: false,
      leverage: false,
      moneyMarket: false,
    });
    expect(builder).toContain("whether they want to take a partner fee");
    expect(builder).toContain("set none unless they say so");
    expect(
      await instructions({ builder: false, swap: true, bridge: true, leverage: false, moneyMarket: false }),
    ).not.toContain("whether they want to take");
  });

  it("say a withdraw can't be cancelled here yet, where they name the leverage cancel", async () => {
    const text = await instructions({ builder: false, swap: false, bridge: false, leverage: true, moneyMarket: false });
    expect(text).toContain("To cancel a submitted deposit, use `sodax_leverage_cancel`");
    expect(text).toContain("a withdraw can't be cancelled here yet: unfilled, it is refunded");
  });

  it("tell a swap or bridge connection without a partner fee, once, how to take one", async () => {
    const said = "This connection takes no partner fee.";
    for (const toolsets of [
      { builder: false, swap: true, bridge: false, leverage: false, moneyMarket: false },
      { builder: false, swap: false, bridge: true, leverage: false, moneyMarket: false },
      { builder: true, swap: true, bridge: true, leverage: false, moneyMarket: false },
    ]) {
      const text = await instructions(toolsets);
      expect(text.split(said).length).toBe(2);
      expect(text).toContain("`partnerAddress` and `partnerFeeBps`");
      expect(text).toContain("never pass an address or a rate to a tool");
    }
    // Nothing to set on a connection that prepares no swap or bridge, or that takes a fee already.
    expect(
      await instructions({ builder: true, swap: false, bridge: false, leverage: false, moneyMarket: false }),
    ).not.toContain(said);
    expect(
      await instructions({ builder: false, swap: true, bridge: true, leverage: false, moneyMarket: false }, true),
    ).not.toContain(said);
    // A money market connection takes it on a borrow, from what is paid out.
    const moneyMarket = await instructions({
      builder: false,
      swap: false,
      bridge: false,
      leverage: false,
      moneyMarket: true,
    });
    expect(moneyMarket).toContain(said);
    expect(moneyMarket).toContain("money market borrow");
    expect(moneyMarket).toContain("a borrow's is taken from what it pays out");
  });

  it("tell a swap connection where the user gets help, with the requestId to give", async () => {
    const swap = await instructions({ builder: false, swap: true, bridge: false, leverage: false, moneyMarket: false });
    expect(swap).toContain("ask the SODAX team on Discord, https://www.sodax.com/discord, giving the requestId");
    expect(
      await instructions({ builder: true, swap: false, bridge: false, leverage: false, moneyMarket: false }),
    ).not.toContain("discord");
  });

  it("tell a keyless default connection, last, that the swap tools need a key", async () => {
    const builder = await instructions({
      builder: true,
      swap: false,
      bridge: false,
      leverage: false,
      moneyMarket: false,
    });
    const keyless = selectToolsets(undefined, {
      apiKey: "missing",
      switches: { swap: true, bridge: false, leverage: false, moneyMarket: false },
    });
    expect(builder).not.toContain("x-api-key");
    expect(await instructions(keyless)).toBe(`${builder}\n\n${keyless.keyHint}`);
  });

  it("tell a builder connection, last, that its malformed key is dropped", async () => {
    const builder = await instructions({
      builder: true,
      swap: false,
      bridge: false,
      leverage: false,
      moneyMarket: false,
    });
    const malformed = selectToolsets("builder", {
      apiKey: "malformed",
      switches: { swap: false, bridge: false, leverage: false, moneyMarket: false },
    });
    expect(await instructions(malformed)).toBe(`${builder}\n\n${malformed.keyHint}`);
  });
});

// The MCP Registry manifest. The registry drops `tools` on publish; the list is hand-written docs, so it is
// checked against what a client gets.
describe("server.json", () => {
  const readJson = (file: string) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf-8"));
  const meta = readJson("server.json") as {
    version: string;
    description: string;
    remotes: { headers: { name: string; choices?: string[] }[] }[];
    tools: { name: string; description: string }[];
  };

  // The proxied docs tools change with docs.sodax.com, so only the docs meta-tools are listed.
  it("lists every static tool a keyed connection gets with no switch set, and nothing else", async () => {
    const served = (await toolList({ builder: true, ...readSwitches({}) })).map(tool => tool.name);
    expect(meta.tools.map(tool => tool.name).sort()).toEqual(served.sort());
  });

  it("gives every tool a description", () => {
    for (const tool of meta.tools) {
      expect(tool.description.trim(), `${tool.name} has no description`).not.toBe("");
    }
  });

  it("carries the package.json version (release-please bumps both)", () => {
    expect(meta.version).toBe(readJson("package.json").version);
  });

  it("offers every profile, under a description within the registry's 100 characters", () => {
    const profile = meta.remotes[0].headers.find(header => header.name === "x-sodax-profile");
    expect(profile?.choices?.slice().sort()).toEqual(Object.keys(describeProfiles(readSwitches({}))).sort());
    expect(meta.description.length).toBeLessThanOrEqual(100);
  });
});
