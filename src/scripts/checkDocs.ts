#!/usr/bin/env node
/**
 * `pnpm check:docs`, run by the Drift Check: docs.sodax.com must still list each docs tool this server proxies, with
 * the description and inputSchema it serves. Exits 0 when they match, 1 when one differs or the docs MCP can't be read.
 */
import { writeSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DOCS_MCP_URL, DOCS_TOOLS, listDocsTools } from "../services/docsProxy.js";
import { proxyName, registerDocsTools } from "../tools/docsProxy.js";

/** Each docs tool's inputSchema as a client gets it from this server, by served name. */
async function servedSchemas(): Promise<Map<string, unknown>> {
  const server = new McpServer({ name: "check-docs", version: "0" });
  registerDocsTools(server);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "check-docs", version: "0" });
  await client.connect(clientSide);
  // The served schema names its JSON Schema draft; upstream's doesn't.
  const schemas = new Map(
    (await client.listTools()).tools.map(({ name, inputSchema: { $schema: _, ...schema } }) => [name, schema]),
  );
  await client.close();
  return schemas;
}

async function problems(): Promise<string[]> {
  let upstream: Awaited<ReturnType<typeof listDocsTools>>;
  try {
    upstream = await listDocsTools();
  } catch (error) {
    return [`The docs MCP (${DOCS_MCP_URL}) can't be read: ${String(error)}`];
  }
  const served = await servedSchemas();
  return DOCS_TOOLS.flatMap(tool => {
    const listed = upstream.find(({ name }) => name === tool.name);
    if (!listed) return [`${tool.name} is no longer listed by docs.sodax.com`];
    const ours = served.get(proxyName(tool));
    const differs: string[] = [];
    if (!isDeepStrictEqual(ours, listed.inputSchema)) {
      differs.push(
        `${tool.name}: inputSchema differs\n  served:   ${JSON.stringify(ours)}\n  upstream: ${JSON.stringify(listed.inputSchema)}`,
      );
    }
    if (listed.description !== tool.description) {
      differs.push(
        `${tool.name}: description differs\n  served:   ${JSON.stringify(tool.description)}\n  upstream: ${JSON.stringify(listed.description)}`,
      );
    }
    return differs;
  });
}

const found = await problems();
// Synchronous, as exit follows.
writeSync(
  2,
  found.length > 0
    ? `❌ The docs proxy no longer matches docs.sodax.com:\n${found.join("\n")}\nUpdate DOCS_TOOLS in src/services/docsProxy.ts and the tool snapshot.\n`
    : `✅ The docs proxy matches docs.sodax.com: ${DOCS_TOOLS.map(({ name }) => name).join(", ")}\n`,
);
process.exit(found.length > 0 ? 1 : 0);
