/**
 * The SODAX docs MCP client: the two docs.sodax.com tools this server serves, calls proxied to them, and a probe of
 * whether docs.sodax.com still lists them.
 *
 * History: docs.sodax.com migrated from GitBook to Mintlify. The old
 * `/~gitbook/mcp` endpoint now returns HTTP 405; this proxy targets the
 * Mintlify endpoint `/mcp` (MCP protocol 2025-06-18, SSE-framed HTTP).
 */

import { notifyError } from "./discord.js";
import { BadResponseError, HttpError, timedFetch } from "./http.js";
import { logger } from "./logger.js";
import { failedResult, markFailure } from "./toolFailure.js";

// SODAX docs MCP endpoint (Mintlify). The retired GitBook endpoint was
// `https://docs.sodax.com/~gitbook/mcp` and now 405s.
export const DOCS_MCP_URL = "https://docs.sodax.com/mcp";
const DOCS_TIMEOUT_MS = 30_000;
const DOCS_PROTOCOL_VERSION = "2025-06-18";

// MCP session id, if the docs server issues one via the `Mcp-Session-Id`
// response header. Mintlify currently answers statelessly (no session), so this
// stays null; captured and echoed back defensively in case that changes.
let sessionId: string | null = null;

/** A docs.sodax.com tool this server serves: each param is a required string, keyed to its description. */
export interface DocsTool {
  name: string;
  description: string;
  params: Record<string, string>;
}

/**
 * The docs MCP tools served, as docs.sodax.com declares them; `pnpm check:docs` diffs them with upstream's.
 * A fixed list: the write-capable `submit_feedback` it also lists stays out of this read-only server.
 */
export const DOCS_TOOLS: readonly DocsTool[] = [
  {
    name: "search_sodax_docs",
    description:
      "Search across the SODAX Docs knowledge base to find relevant information, code examples, API references, and guides. Use this tool when you need to answer questions about SODAX Docs, find specific documentation, understand how features work, or locate implementation details. The search returns contextual content with titles and direct links to the documentation pages. If you need the full content of a specific page, use the query_docs_filesystem tool to `head` or `cat` the page path (append `.mdx` to the path returned from search — e.g. a result at `/some/page` is read with `head -200 /some/page.mdx`).",
    params: {
      query: "Search query",
    },
  },
  {
    name: "query_docs_filesystem_sodax_docs",
    description:
      'Run a read-only shell-like query against a virtualized, in-memory filesystem rooted at `/` that contains ONLY the SODAX Docs documentation pages. This is NOT a shell on any real machine — nothing runs on the user\'s computer, the server host, or any network. The filesystem is a sandbox backed by documentation chunks.\n\nThis is how you read documentation pages: there is no separate "get page" tool. To read a page, pass its `.mdx` path to `head` or `cat` — a page at the URL path `/some/page` lives at `/some/page.mdx`. To search the docs with exact keyword or regex matches, use `rg`. To understand the docs structure, use `tree` or `ls`.\n\n**Paths are specific to this site — never guess them.** Discover real paths with `tree / -L 2`, `ls /`, or the search tool before reading. If a path does not exist, that only means the guess was wrong; it does NOT mean the topic is undocumented — use `rg -il "keyword" /` to find where it is covered.\n\n**Workflow:** Start with the search tool for broad or conceptual queries like "how to authenticate" or "rate limiting". Use this tool when you need exact keyword/regex matching, structural exploration, or to read the full content of a specific page by path.\n\nSupported commands: rg (ripgrep), grep, find, tree, ls, cat, head, tail, stat, wc, sort, uniq, cut, sed, jq, plus basic text utilities. No writes, no network, no process control. Run `--help` on any command for usage.\n\nEach call is STATELESS: the working directory always resets to `/` and no shell variables, aliases, or history carry over between calls. If you need to operate in a subdirectory, chain commands in one call with `&&` or pass absolute paths (e.g., `cd /some-directory && ls` or `ls /some-directory`). Do NOT assume that `cd` in one call affects the next call.\n\nExamples (replace the placeholder paths with real ones from `tree` or search):\n- `tree / -L 2` — see the top-level directory layout\n- `rg -il "rate limit" /` — find all files mentioning "rate limit"\n- `rg -C 3 "apiKey" /some-directory/` — show matches with 3 lines of context around each hit\n- `head -80 /some/page.mdx` — read the top 80 lines of a specific page\n- `head -80 /page-one.mdx /page-two.mdx /section/page-three.mdx` — read multiple pages in one call\n- `cat /some/page.mdx` — read a full page when you need everything\n\nOutput is truncated to 30KB per call. Prefer targeted `rg -C` or `head -N` over broad `cat` on large files. To read only the relevant sections of a large file, use `rg -C 3 "pattern" /path/file.mdx`. Batch multiple file reads into a single `head` or `cat` call whenever possible.\n\nWhen referencing pages in your response to the user, convert filesystem paths to URL paths by removing the `.mdx` extension. For example, `/some/page.mdx` becomes `/some/page`.',
    params: {
      command:
        'A shell command to run against the virtualized documentation filesystem (e.g., `rg -il "keyword" /`, `tree / -L 2`, `head -80 /path/file.mdx`).',
    },
  },
];

export interface DocsToolResult {
  content: Array<{
    type: string;
    text?: string;
    [key: string]: unknown;
  }>;
  isError?: boolean;
}

/**
 * The docs MCP returns either plain JSON or SSE-framed JSON
 * (`event: message\ndata: {...}\n\n`). Pull the JSON out either way.
 * Returns the raw text if it parses as neither — notifications come back
 * with an empty body and shouldn't surface as errors.
 */
function parseDocsResponse(text: string): unknown {
  if (!text) return text;
  if (/^(event:|data:)/m.test(text)) {
    for (const line of text.split("\n")) {
      if (line.startsWith("data:")) {
        const jsonStr = line.slice(5).trim();
        try {
          return JSON.parse(jsonStr);
        } catch {
          // fall through to plain-JSON parse
        }
      }
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function postDocs(body: unknown): Promise<unknown> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;

  const { response, body: text } = await timedFetch(
    DOCS_MCP_URL,
    { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(DOCS_TIMEOUT_MS) },
    response => response.ok,
    response => response.text(),
  );

  // Capture a session id if the server starts issuing one.
  const issued = response.headers.get("mcp-session-id");
  if (issued) sessionId = issued;

  if (!response.ok) {
    throw new HttpError(`HTTP ${response.status} ${response.statusText} from SODAX docs MCP`, response.status);
  }

  return parseDocsResponse(text);
}

/** The docs server's own JSON-RPC error answer. */
class DocsRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocsRpcError";
  }
}

/**
 * Send a JSON-RPC request to the docs MCP
 */
async function sendMcpRequest(method: string, params?: unknown): Promise<unknown> {
  const raw = await postDocs({
    jsonrpc: "2.0",
    id: Date.now(),
    method,
    params: params || {},
  });

  if (typeof raw !== "object" || raw === null) {
    const preview = typeof raw === "string" ? raw.slice(0, 200) : String(raw);
    throw new BadResponseError(`MCP ${method}: expected JSON-RPC object, got ${typeof raw} (${preview})`);
  }

  const data = raw as { error?: { message?: string }; result?: unknown };
  if (data.error) {
    throw new DocsRpcError(data.error.message || "MCP request failed");
  }

  return data.result;
}

/**
 * Initialize the MCP connection (required by some servers)
 */
async function initializeConnection(): Promise<void> {
  try {
    await sendMcpRequest("initialize", {
      protocolVersion: DOCS_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: {
        name: "sodax-mcp",
        version: "1.0.0",
      },
    });

    // Send initialized notification (fire-and-forget; response is ignored)
    await postDocs({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
  } catch (error) {
    // Some servers don't require initialization, continue anyway
    logger.debug({ err: error }, "docs MCP init (optional) failed");
  }
}

/** Upstream's tools/list; throws when the docs MCP doesn't answer. */
export async function listDocsTools(): Promise<{ name: string; description?: string; inputSchema?: unknown }[]> {
  await initializeConnection();
  const result = (await sendMcpRequest("tools/list")) as
    | { tools?: { name: string; description?: string; inputSchema?: unknown }[] }
    | undefined;
  return result?.tools ?? [];
}

async function listsServedTools(): Promise<boolean> {
  try {
    const listed = await listDocsTools();
    return DOCS_TOOLS.every(({ name }) => listed.some(tool => tool.name === name));
  } catch {
    return false; // the request's own "Upstream call" record says why
  }
}

// docs_health and docs_refresh are open to every caller: the docs MCP is probed at most once a minute.
const PROBE_MIN_INTERVAL_MS = 60_000;
// The last minute's probe, kept while it runs so concurrent callers share it.
let lastProbe: { at: number; up: Promise<boolean> } | undefined;
// The latest probe's answer, for /health and the heartbeat; false until one finishes.
let docsUp = false;

/** Whether docs.sodax.com answers and lists every served tool; `fresh` is false when the last minute's probe answered. */
export async function probeDocs(): Promise<{ up: boolean; fresh: boolean }> {
  if (lastProbe && Date.now() - lastProbe.at < PROBE_MIN_INTERVAL_MS) return { up: await lastProbe.up, fresh: false };
  const probe = { at: Date.now(), up: listsServedTools() };
  lastProbe = probe;
  const up = await probe.up;
  // A probe can outlast the minute (three requests of up to 30 s each): only the latest one sets the answer.
  if (lastProbe === probe) docsUp = up;
  return { up, fresh: true };
}

// /health and the heartbeat read the latest probe; this keeps it at most 10 minutes old.
const WATCH_INTERVAL_MS = 10 * 60_000;

/** Probes docs.sodax.com now, alerting when it doesn't list the docs tools, and every 10 minutes after. */
export function watchDocs(): void {
  void probeDocs().then(({ up }) => {
    if (!up) {
      void notifyError(
        "SDK docs proxy unavailable at startup",
        `${DOCS_MCP_URL} doesn't list the docs tools: they are served, but docs_* calls fail until it does.`,
      );
    }
  });
  setInterval(() => void probeDocs(), WATCH_INTERVAL_MS).unref();
}

/** The latest probe's answer and the served tool count; no request. */
export const docsHealth = () => ({ healthy: docsUp, toolCount: DOCS_TOOLS.length });

/**
 * Call a tool on the docs MCP server
 */
export async function callDocsTool(toolName: string, args: Record<string, unknown>): Promise<DocsToolResult> {
  // Defence in depth: never forward a call to a tool outside DOCS_TOOLS, even if a caller constructs the name.
  if (!DOCS_TOOLS.some(tool => tool.name === toolName)) {
    return {
      content: [{ type: "text", text: `Unknown docs tool: ${toolName}` }],
      isError: true,
    };
  }

  try {
    // Ensure connection is initialized
    await initializeConnection();

    const result = (await sendMcpRequest("tools/call", {
      name: toolName,
      arguments: args,
    })) as DocsToolResult;

    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    const result = failedResult(error, `Error calling SODAX docs tool: ${message}`);
    // The docs server answered with its own JSON-RPC error: its tool's failure (the arguments, maybe), not ours.
    if (error instanceof DocsRpcError) return markFailure(result, { code: "DOCS_RPC_ERROR" });
    // This server builds the whole request, so a 4xx other than throttling is the docs endpoint moved or gone.
    if (error instanceof HttpError && error.status < 500 && error.status !== 429) {
      return markFailure(result, { code: "DOCS_UNAVAILABLE" });
    }
    return result;
  }
}
