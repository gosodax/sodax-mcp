/**
 * The docs tools: two of docs.sodax.com's MCP tools, served under a `docs_` prefix and proxied there, and three that
 * check and list them.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { DOCS_TOOLS, type DocsTool, callDocsTool, probeDocs } from "../services/docsProxy.js";
import { type ToolFailure, failureOf, markFailure } from "../services/toolFailure.js";
import { registerAppTool } from "../services/toolRegistry.js";

const DOCS_READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: true,
};

/** The name a docs tool is served under. */
export const proxyName = (tool: DocsTool) => `docs_${tool.name}`;

// Each param a required string, as docs.sodax.com declares it.
const shapeOf = (tool: DocsTool) =>
  Object.fromEntries(Object.entries(tool.params).map(([key, description]) => [key, z.string().describe(description)]));

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });

/** "- `docs_…`: description" per served tool, as docs_refresh lists them. */
const toolLines = () => DOCS_TOOLS.map(tool => `- \`${proxyName(tool)}\`: ${tool.description}`).join("\n");

/** One tool's section in docs_list_tools. */
const toolSection = (tool: DocsTool) =>
  `### \`${proxyName(tool)}\`\n${tool.description}\n\n**Parameters:**\n${Object.entries(tool.params)
    .map(([key, description]) => `  - \`${key}\`: string (required) — ${description}`)
    .join("\n")}`;

/** A docs tool's failure as the agent sees it, with the way out; its code goes to the call's log record. */
function docsFailure(text: string, failure: ToolFailure) {
  return markFailure(
    {
      content: [
        {
          type: "text" as const,
          text: `⚠️ ${text}\n\nTry docs_refresh to reconnect, or visit https://docs.sodax.com directly.`,
        },
      ],
      isError: true,
    },
    failure,
  );
}

/** One call to a served docs tool, forwarded to docs.sodax.com. */
async function callProxied(tool: DocsTool, args: Record<string, unknown>) {
  const result = await callDocsTool(tool.name, args);

  // Guard a malformed/contentless upstream reply (untrusted surface)
  // so it degrades to a friendly message instead of throwing a raw
  // TypeError on result.isError / result.content.map below.
  if (!result || !Array.isArray(result.content)) {
    return docsFailure(`${proxyName(tool)} returned an unexpected response.`, {
      code: "UPSTREAM_BAD_RESPONSE",
    });
  }

  // Add helpful context if the call failed. A call that never reached the docs server says why; one it
  // answered with an error is its tool's.
  if (result.isError) {
    return docsFailure(
      `${proxyName(tool)} failed: ${result.content[0]?.text || "Unknown error"}`,
      failureOf(result) ?? { code: "DOCS_TOOL_ERROR" },
    );
  }

  return {
    content: result.content.map(c => ({
      type: c.type as "text",
      text: c.text || JSON.stringify(c),
    })),
    isError: result.isError,
  };
}

/** The docs tools. Registering makes no request: docs.sodax.com is reached only when one is called. */
export function registerDocsTools(server: McpServer): void {
  registerAppTool(
    server,
    "sdkDocs",
    "docs_health",
    "Check SDK documentation availability. Call this first if docs tools seem unavailable.",
    {},
    DOCS_READ_ONLY,
    async () => {
      const { up } = await probeDocs();
      return text(
        up
          ? `✅ SDK Docs available. ${DOCS_TOOLS.length} tools ready.\n\nExample tools: ${DOCS_TOOLS.map(proxyName).join(", ")}\n\nUse docs_list_tools for the full list, or call any docs_* tool directly.`
          : "⚠️ SDK Docs temporarily unavailable.\n\n**What you can do:**\n1. Try `docs_refresh` to reconnect\n2. Visit https://docs.sodax.com directly\n3. Use SODAX API tools (sodax_*) which work independently",
      );
    },
  );

  registerAppTool(
    server,
    "sdkDocs",
    "docs_refresh",
    "Reconnect to SDK documentation. Use if docs seem stale or unavailable.",
    {},
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    async () => {
      const { up, fresh } = await probeDocs();
      if (fresh && !up) {
        return text(
          "⚠️ Could not connect to docs.sodax.com\n\nThe SODAX docs MCP may be temporarily unavailable. Try again later or visit https://docs.sodax.com directly.",
        );
      }
      const status = fresh ? "✅ Refreshed" : "Not refreshed: a refresh already ran in the last minute";
      return text(`${status}. ${DOCS_TOOLS.length} SDK documentation tools available:\n\n${toolLines()}`);
    },
  );

  registerAppTool(
    server,
    "sdkDocs",
    "docs_list_tools",
    "List all SDK documentation tools with parameters. Essential for discovering what's available.",
    {},
    DOCS_READ_ONLY,
    async () =>
      text(
        `# SDK Documentation Tools\n\n${DOCS_TOOLS.length} tools from docs.sodax.com:\n\n---\n\n${DOCS_TOOLS.map(toolSection).join("\n\n---\n\n")}`,
      ),
  );

  for (const tool of DOCS_TOOLS) {
    registerAppTool(
      server,
      "sdkDocs",
      proxyName(tool),
      `[SDK Docs] ${tool.description}`,
      shapeOf(tool),
      DOCS_READ_ONLY,
      args => callProxied(tool, args),
    );
  }
}
