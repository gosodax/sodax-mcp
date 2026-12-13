import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { docsMcp } from "../__fixtures__/docsMcp.js";

type Handler = (args?: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

/** Registers the docs tools on a fake server and returns their handlers by name, in registration order. */
async function loadDocsTools(): Promise<Map<string, Handler>> {
  const { registerDocsTools } = await import("./docsProxy.js");
  const handlers = new Map<string, Handler>();
  const server = {
    tool: (...args: unknown[]) => handlers.set(args[0] as string, args[args.length - 1] as Handler),
  } as unknown as McpServer;
  registerDocsTools(server);
  return handlers;
}

async function loadDocsTool(name: string): Promise<Handler> {
  const handler = (await loadDocsTools()).get(name);
  if (!handler) throw new Error(`${name} not registered`);
  return handler;
}

let upstream: ReturnType<typeof docsMcp>["state"];
let fetchSpy: MockInstance<typeof fetch>;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  const fake = docsMcp();
  upstream = fake.state;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(fake.fetch);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("registerDocsTools", () => {
  it("registers the five docs tools without a request", async () => {
    const handlers = await loadDocsTools();

    expect([...handlers.keys()]).toEqual([
      "docs_health",
      "docs_refresh",
      "docs_list_tools",
      "docs_search_sodax_docs",
      "docs_query_docs_filesystem_sodax_docs",
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("docs_health", () => {
  it("lists the docs tools when upstream is up", async () => {
    const health = await loadDocsTool("docs_health");

    expect((await health()).content[0]?.text).toBe(
      "✅ SDK Docs available. 2 tools ready.\n\nExample tools: docs_search_sodax_docs, docs_query_docs_filesystem_sodax_docs\n\nUse docs_list_tools for the full list, or call any docs_* tool directly.",
    );
  });

  it("says the docs are unavailable when upstream is down", async () => {
    upstream.down = true;
    const health = await loadDocsTool("docs_health");

    expect((await health()).content[0]?.text).toMatch(/^⚠️ SDK Docs temporarily unavailable\./);
  });
});

describe("docs_refresh", () => {
  it("reaches upstream at most once per minute however often it is called", async () => {
    const refresh = await loadDocsTool("docs_refresh");

    await refresh();
    await refresh();
    await refresh();
    expect(upstream.calls["tools/list"]).toBe(1);

    vi.advanceTimersByTime(61_000);
    await refresh();
    expect(upstream.calls["tools/list"]).toBe(2);
  });

  it("says when it reuses a refresh from the last minute", async () => {
    const refresh = await loadDocsTool("docs_refresh");

    expect((await refresh()).content[0]?.text).toMatch(/^✅ Refreshed\. 2 /);
    expect((await refresh()).content[0]?.text).toMatch(
      /^Not refreshed: docs\.sodax\.com was checked in the last minute\. 2 /,
    );
  });

  it("still warns when it reuses a check from the last minute that found upstream down", async () => {
    upstream.down = true;
    const refresh = await loadDocsTool("docs_refresh");

    expect((await refresh()).content[0]?.text).toMatch(/^⚠️ Could not connect to docs\.sodax\.com/);
    const reused = (await refresh()).content[0]?.text;
    expect(reused).toMatch(/^⚠️ Could not connect to docs\.sodax\.com/);
    expect(reused).not.toContain("tools available");
    expect(upstream.calls["tools/list"]).toBe(1);
  });

  it("warns right after docs_health found upstream down", async () => {
    upstream.down = true;
    const handlers = await loadDocsTools();

    expect((await handlers.get("docs_health")?.())?.content[0]?.text).toMatch(/^⚠️ SDK Docs temporarily unavailable/);
    const refreshed = (await handlers.get("docs_refresh")?.())?.content[0]?.text;
    expect(refreshed).toMatch(/^⚠️ Could not connect to docs\.sodax\.com/);
    expect(refreshed).toContain("Try again in a minute or visit https://docs.sodax.com directly.");
  });

  it("says it could not connect when upstream is down, and the proxies stay registered", async () => {
    upstream.down = true;
    const handlers = await loadDocsTools();
    const { docsHealth } = await import("../services/docsProxy.js");

    expect((await handlers.get("docs_refresh")?.())?.content[0]?.text).toMatch(
      /^⚠️ Could not connect to docs\.sodax\.com/,
    );
    expect(docsHealth().healthy).toBe(false);
    expect(handlers.has("docs_search_sodax_docs")).toBe(true);
    expect(handlers.has("docs_query_docs_filesystem_sodax_docs")).toBe(true);
  });
});

describe("docs_list_tools", () => {
  it("lists each served tool and its parameters without a request", async () => {
    const list = await loadDocsTool("docs_list_tools");
    const text = (await list()).content[0]?.text;

    expect(text).toContain("### `docs_search_sodax_docs`");
    expect(text).toContain("  - `query`: string (required) — Search query");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("the proxied tools", () => {
  it("forward a call to the docs MCP tool and return its answer", async () => {
    const search = await loadDocsTool("docs_search_sodax_docs");

    expect(await search({ query: "x" })).toEqual({ content: [{ type: "text", text: "ok" }] });
    expect(upstream.toolCalls).toEqual([{ name: "search_sodax_docs", arguments: { query: "x" } }]);
  });

  it("fail with the way out when upstream is down", async () => {
    upstream.down = true;
    const search = await loadDocsTool("docs_search_sodax_docs");
    const result = await search({ query: "x" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Try docs_refresh to reconnect");
  });
});
