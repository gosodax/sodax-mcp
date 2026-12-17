/**
 * Tool Registry — single source of truth for the tools this server exposes.
 *
 * Every static tool registration in `src/tools/*.ts` (`server.tool()`, or `registerTool()` with an output schema) is routed
 * through `registerAppTool()`, which records `{ name, module, description }`
 * exactly once. Everything that displays tool counts or lists — `/health`,
 * `/api`, the landing-page placeholder injection, and PostHog analytics
 * grouping — derives from this registry, so adding or removing a tool
 * updates them all with no manual count edits.
 *
 * Dynamic SDK docs proxy tools (`docs_search_sodax_docs`, …) are intentionally NOT in
 * the registry: they change at runtime and are counted via
 * `getDocsToolNames()` where needed. Only the three docs_* meta-tools
 * are registered here (module "sdkDocs") so analytics can group them.
 */

import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AnySchema, ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { KEYED_TOOLSETS, type KeyedToolset, TOOLSETS } from "./toolsets.js";

// The builder toolset's modules, in the order `/api` lists them. `sdkDocs` holds the docs_* meta-tools only.
const BUILDER_MODULES = ["config", "intents", "relay", "amm", "moneyMarket", "partnersAndToken", "sdkDocs"] as const;

type KeyedModule = (typeof TOOLSETS)[KeyedToolset]["module"];

/** The module a keyed toolset's tools are counted and listed under: its name, unless a builder module has it. */
export const moduleOf = (toolset: KeyedToolset): KeyedModule => TOOLSETS[toolset].module;

const KEYED_MODULES: readonly KeyedModule[] = KEYED_TOOLSETS.map(moduleOf);

/** Landing-page / `/api` module a tool belongs to. A keyed toolset's tools are one module (`moduleOf`). */
export type ToolModule = (typeof BUILDER_MODULES)[number] | KeyedModule;

/** A module whose tools are static: counted and listed from the registry. */
type StaticModule = Exclude<ToolModule, "sdkDocs">;
const STATIC_MODULES = [...BUILDER_MODULES, ...KEYED_MODULES].filter(
  (module): module is StaticModule => module !== "sdkDocs",
);

type ToolGroup = "api" | "relay" | KeyedModule | "sdkDocs";
type StaticGroup = Exclude<ToolGroup, "sdkDocs">;
const STATIC_GROUPS: readonly StaticGroup[] = ["api", "relay", ...KEYED_MODULES];
const STANDALONE_GROUPS: readonly ToolModule[] = ["relay", "sdkDocs", ...KEYED_MODULES];

const perStaticModule = <T>(value: () => T) =>
  Object.fromEntries(STATIC_MODULES.map(module => [module, value()])) as Record<StaticModule, T>;

export interface RegisteredToolInfo {
  name: string;
  module: ToolModule;
  description: string;
}

const registry: RegisteredToolInfo[] = [];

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

/** Snapshot of every statically registered tool — entries are cloned, so
 * callers can't mutate the singleton registry (safe to iterate/sort). */
export function getRegisteredTools(): readonly RegisteredToolInfo[] {
  return registry.map(t => ({ ...t }));
}

/** Registry lookup for analytics grouping; undefined for dynamic docs_* proxies. */
export function getToolModule(toolName: string): ToolModule | undefined {
  return registry.find(t => t.name === toolName)?.module;
}

/**
 * Tool names grouped by module, in registration order — feeds the `/api`
 * route. `sdkDocs` is excluded (the caller appends the live SDK docs list).
 */
export function getToolNamesByModule(): Record<StaticModule, string[]> {
  const groups = perStaticModule<string[]>(() => []);
  for (const tool of registry) {
    if (tool.module === "sdkDocs") continue;
    groups[tool.module].push(tool.name);
  }
  return groups;
}

/** Per-module counts for the landing-page badges (sdkDocs counted at runtime).
 * Counts in a single pass rather than materializing name arrays just to read
 * their length. */
export function getToolCountsByModule(): Record<StaticModule, number> {
  const counts = perStaticModule(() => 0);
  for (const tool of registry) {
    if (tool.module === "sdkDocs") continue;
    counts[tool.module]++;
  }
  return counts;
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

/**
 * Static per-group counts for `/health` and the landing page. docs_* meta-tools
 * (module "sdkDocs") are excluded — the sdkDocs total is counted at runtime from
 * the live SDK docs tool list, so callers add it to `total`.
 */
export function getStaticToolCounts(): Record<StaticGroup | "total", number> {
  const counts = Object.fromEntries(STATIC_GROUPS.map(group => [group, 0])) as Record<StaticGroup, number>;
  for (const tool of registry) {
    const group = toolGroup(tool.module);
    if (group !== "sdkDocs") counts[group]++;
  }
  return { ...counts, total: STATIC_GROUPS.reduce((sum, group) => sum + counts[group], 0) };
}
