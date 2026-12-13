/** A stand-in for the docs MCP at docs.sodax.com, to answer a fetch spy. Not built. */

import { DOCS_TOOLS } from "../services/docsProxy.js";

interface ListedTool {
  name: string;
  description: string;
  inputSchema: unknown;
}

const descriptionOf = (name: string) => DOCS_TOOLS.find(tool => tool.name === name)?.description ?? "";

/** What docs.sodax.com lists today: the two tools this server serves, as it declares them, and one it doesn't. */
export const LISTED_TOOLS: readonly ListedTool[] = [
  {
    name: "search_sodax_docs",
    description: descriptionOf("search_sodax_docs"),
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "Search query" } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "query_docs_filesystem_sodax_docs",
    description: descriptionOf("query_docs_filesystem_sodax_docs"),
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description:
            'A shell command to run against the virtualized documentation filesystem (e.g., `rg -il "keyword" /`, `tree / -L 2`, `head -80 /path/file.mdx`).',
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    name: "submit_feedback",
    description: "Send feedback.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, feedback: { type: "string" } },
      required: ["path", "feedback"],
    },
  },
];

/**
 * The docs MCP's answers by JSON-RPC method, SSE-framed as Mintlify sends them. `down` fails every request as a dead
 * network does; `hang`, while set, holds each tools/list until it settles; `tools` is what tools/list lists.
 */
export function docsMcp() {
  const state = {
    down: false,
    hang: undefined as Promise<void> | undefined,
    tools: [...LISTED_TOOLS],
    /** Requests per method. */
    calls: {} as Record<string, number>,
    /** Each tools/call's params. */
    toolCalls: [] as unknown[],
  };
  const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params?: unknown };
    state.calls[method] = (state.calls[method] ?? 0) + 1;
    if (state.down) throw new TypeError("fetch failed");
    let result: unknown = {};
    if (method === "tools/list") {
      if (state.hang) await state.hang;
      result = { tools: state.tools };
    } else if (method === "tools/call") {
      state.toolCalls.push(params);
      result = { content: [{ type: "text", text: "ok" }] };
    }
    // A notification gets an empty body.
    if (method.startsWith("notifications/")) return new Response("", { status: 202 });
    return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", result })}\n\n`, { status: 200 });
  };
  return { state, fetch };
}
