import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LISTED_TOOLS, docsMcp } from "../__fixtures__/docsMcp.js";

const writeSync = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async importOriginal => ({ ...(await importOriginal<typeof import("node:fs")>()), writeSync }));

let upstream: ReturnType<typeof docsMcp>["state"];
let exit: MockInstance<typeof process.exit>;

/** Runs the script once; what it wrote to stderr. */
async function run(): Promise<string> {
  await import("./checkDocs.js");
  return String(writeSync.mock.calls.at(-1)?.[1]);
}

beforeEach(() => {
  vi.resetModules();
  writeSync.mockClear();
  const fake = docsMcp();
  upstream = fake.state;
  vi.spyOn(globalThis, "fetch").mockImplementation(fake.fetch);
  exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("check:docs", () => {
  it("exits 0 when docs.sodax.com declares the inputs served", async () => {
    expect(await run()).toMatch(/^✅/);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("exits 1 when an input's description changes upstream", async () => {
    upstream.tools = LISTED_TOOLS.map(tool =>
      tool.name === "search_sodax_docs"
        ? {
            ...tool,
            inputSchema: {
              type: "object",
              properties: { query: { type: "string", description: "What to look for" } },
              required: ["query"],
              additionalProperties: false,
            },
          }
        : tool,
    );

    expect(await run()).toContain("search_sodax_docs: inputSchema differs");
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("exits 1 when a tool's description changes upstream", async () => {
    upstream.tools = LISTED_TOOLS.map(tool =>
      tool.name === "query_docs_filesystem_sodax_docs" ? { ...tool, description: "Read pages at `/page.md`." } : tool,
    );

    const output = await run();
    expect(output).toContain("query_docs_filesystem_sodax_docs: description differs");
    expect(output).not.toContain("inputSchema differs");
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("exits 1 when docs.sodax.com stops listing a served tool", async () => {
    upstream.tools = LISTED_TOOLS.filter(tool => tool.name !== "query_docs_filesystem_sodax_docs");

    expect(await run()).toContain("query_docs_filesystem_sodax_docs is no longer listed");
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("exits 1 when the docs MCP can't be read", async () => {
    upstream.down = true;

    expect(await run()).toContain("can't be read");
    expect(exit).toHaveBeenCalledWith(1);
  });
});
