/**
 * Tool Registry — single source of truth for the tools this server exposes.
 *
 * Every tool registration in `src/tools/*.ts` (`server.tool()`, or `registerTool()` with an output schema) is routed
 * through `registerAppTool()`, which records `{ name, module, description }`
 * exactly once. Everything that displays tool counts or lists — `/health`,
 * `/api`, the landing-page placeholder injection, and PostHog analytics
 * grouping — derives from this registry, so adding or removing a tool
 * updates them all with no manual count edits.
 */

import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AnySchema, ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { ZodRawShape } from "zod";
import { KEYED_TOOLSETS, type KeyedToolset, TOOLSETS } from "./toolsets.js";

// The builder's data modules, in the order `/api` lists them; the keyed toolsets' modules follow, the docs tools last.
const BUILDER_MODULES = ["config", "intents", "relay", "amm", "moneyMarket", "partnersAndToken"] as const;

type KeyedModule = (typeof TOOLSETS)[KeyedToolset]["module"];

/** The module a keyed toolset's tools are counted and listed under: its name, unless a builder module has it. */
export const moduleOf = (toolset: KeyedToolset): KeyedModule => TOOLSETS[toolset].module;

const KEYED_MODULES: readonly KeyedModule[] = KEYED_TOOLSETS.map(moduleOf);

/** Landing-page / `/api` module a tool belongs to. A keyed toolset's tools are one module (`moduleOf`). */
export type ToolModule = (typeof BUILDER_MODULES)[number] | KeyedModule | "sdkDocs";
const MODULES: readonly ToolModule[] = [...BUILDER_MODULES, ...KEYED_MODULES, "sdkDocs"];

type ToolGroup = "api" | "relay" | KeyedModule | "sdkDocs";
const GROUPS: readonly ToolGroup[] = ["api", "relay", ...KEYED_MODULES, "sdkDocs"];
const STANDALONE_GROUPS: readonly ToolModule[] = ["relay", "sdkDocs", ...KEYED_MODULES];

export interface RegisteredToolInfo {
  name: string;
  module: ToolModule;
  description: string;
}

const registry: RegisteredToolInfo[] = [];

/** Annotations of a tool that only reads from the network. */
export const READ_ONLY: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };

/**
 * Register a tool with the MCP server AND record it in the registry.
 * Signature mirrors the `server.tool(name, description, schema, annotations, cb)`
 * overload used everywhere in `src/tools/*.ts`, plus a leading `module`.
 *
 * Safe to call on every per-request McpServer instance — the registry
 * dedupes by tool name, the MCP registration happens each time.
 *
 * A tool with an `outputSchema` registers through `registerTool()`, the only overload that takes one: the SDK then
 * checks every result that isn't an error against it, and a client that listed the tools checks errors too.
 */
export function registerAppTool<Args extends ZodRawShapeCompat>(
  server: McpServer,
  module: ToolModule,
  name: string,
  description: string,
  paramsSchema: Args,
  annotations: ToolAnnotations,
  cb: ToolCallback<Args>,
  outputSchema?: AnySchema,
): void {
  if (!registry.some(t => t.name === name)) {
    registry.push({ name, module, description });
  }
  if (outputSchema) {
    server.registerTool(name, { description, inputSchema: paramsSchema, outputSchema, annotations }, cb);
  } else {
    server.tool(name, description, paramsSchema, annotations, cb);
  }
}

/**
 * Each tool's input shape as `registrars` register it, on a recorder: nothing is served, but the tools land in the
 * registry as on a real server.
 */
export function recordTools(registrars: readonly ((server: McpServer) => void)[]): Record<string, ZodRawShape> {
  const inputs: Record<string, ZodRawShape> = {};
  // Both overloads registerAppTool uses: one with an output schema goes through registerTool.
  const recorder = {
    tool: (name: string, _description: string, inputSchema: ZodRawShape) => {
      inputs[name] = inputSchema;
    },
    registerTool: (name: string, config: { inputSchema: ZodRawShape }) => {
      inputs[name] = config.inputSchema;
    },
  } as unknown as McpServer;
  for (const register of registrars) register(recorder);
  return inputs;
}

/** Snapshot of every registered tool — entries are cloned, so
 * callers can't mutate the singleton registry (safe to iterate/sort). */
export function getRegisteredTools(): readonly RegisteredToolInfo[] {
  return registry.map(t => ({ ...t }));
}

/** Registry lookup for analytics grouping; undefined for a tool not registered. */
export function getToolModule(toolName: string): ToolModule | undefined {
  return registry.find(t => t.name === toolName)?.module;
}

/** Tool names grouped by module, in registration order: `/api` lists them and the landing page counts them. */
export function getToolNamesByModule(): Record<ToolModule, string[]> {
  const groups = Object.fromEntries(MODULES.map(module => [module, [] as string[]])) as Record<ToolModule, string[]>;
  for (const tool of registry) groups[tool.module].push(tool.name);
  return groups;
}

/**
 * The group a module reports under, in `/health` and in analytics: `relay`,
 * `sdkDocs` and each keyed toolset stand alone; every other module is `api`. Deriving `api`
 * as "everything else" means a newly added module is counted automatically
 * rather than silently dropped by an allowlist.
 */
export function toolGroup(module: ToolModule): ToolGroup {
  return STANDALONE_GROUPS.includes(module) ? (module as ToolGroup) : "api";
}

/** Per-group counts for `/health` and the landing page, `total` first as `/health` shows it. */
export function getToolCounts(): Record<ToolGroup | "total", number> {
  const counts = Object.fromEntries(GROUPS.map(group => [group, 0])) as Record<ToolGroup, number>;
  for (const tool of registry) counts[toolGroup(tool.module)]++;
  return { total: registry.length, ...counts };
}
