/**
 * API Drift Check
 *
 * Fetches the live OpenAPI specs from the SODAX APIs at startup (and on demand
 * via `pnpm check:drift`) and compares them to what each MCP tool claims to
 * expose. Five sub-checks run:
 *
 *   1. Endpoint coverage   — every spec path has a registered tool
 *   2. Param drift         — spec's query + path params match the tool's
 *   3. Required-flag drift — spec's required params match the tool's
 *   4. Response-field drift — spec's 200 response fields match the tool's
 *                             frozen contract (only for endpoints whose
 *                             service returns a typed shape)
 *   5. Called routes       — every bridge/leverage-yield route the MCP calls
 *                             is in its API's spec and requires what it did
 *
 * The endpoints and routes live in `apiDriftContract.ts`; a tool's params and
 * required flags are read from its input schema.
 *
 * The CLI entrypoint (`src/scripts/checkDrift.ts`) exits non-zero on drift or when a spec can't be read;
 * the startup call in `src/index.ts` is fire-and-forget and never throws.
 *
 * When called with `{ notify: true }` (prod server startup only) and drift is
 * detected, a summary is POSTed to `DISCORD_WEBHOOK_URL` if that env var is
 * non-empty. The CLI path passes `notify: false` so `pnpm check:drift` stays
 * side-effect-free; an empty/unset webhook (staging) means no network call.
 * The notifier catches and logs its own errors — it never crashes the server.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodRawShape } from "zod";
import { SODAX_API_BASE_URL } from "../constants.js";
import { registerSodaxApiTools } from "../tools/sodaxApi.js";
import { type OpenApiSchema, diff, requiredFields, resolveResponseFields } from "./apiDriftCheckUtils.js";
import { CALLED_ROUTES, type ContractEntry, type EndpointKey, TOOL_CONTRACT } from "./apiDriftContract.js";
import { DISCORD_CONTENT_LIMIT, postToDiscord } from "./discord.js";
import { fetchJson } from "./http.js";
import { logger } from "./logger.js";

interface ToolContract extends ContractEntry {
  /** Query + path param names declared by the tool (excl. MCP-only `format`). */
  params: string[];
  /** The tool's non-optional params plus the path's, unless the entry sets them. */
  requiredParams: string[];
}

interface OpenApiParameter {
  name: string;
  in: "query" | "path" | "header" | "cookie";
  required?: boolean;
}

interface OpenApiOperation {
  parameters?: OpenApiParameter[];
  requestBody?: { content?: { "application/json"?: { schema?: OpenApiSchema } } };
  responses?: {
    "200"?: {
      content?: {
        "application/json"?: {
          schema?: OpenApiSchema;
        };
      };
    };
  };
}

interface OpenApiSpec {
  paths: Record<string, Record<string, OpenApiOperation>>;
  components?: {
    schemas?: Record<string, OpenApiSchema>;
  };
}

interface DriftIssue {
  endpoint: EndpointKey;
  kind: "param-missing" | "param-extra" | "required-missing" | "required-extra" | "field-missing" | "field-extra";
  detail: string;
}

export interface DriftReport {
  /** False when a spec couldn't be read: the data API's skips everything, a called API's only its routes. */
  checked: boolean;
  hasDrift: boolean;
  summary: {
    totalEndpoints: number;
    endpointGaps: number;
    /** Called bridge/leverage-yield routes missing from their API's spec. */
    routeGaps: number;
    paramGaps: number;
    requiredGaps: number;
    fieldGaps: number;
    uncovered: number;
  };
  /** The specs that couldn't be read and the issues, one per line; empty when all is clean. */
  details: string;
}

export interface DriftCheckOptions {
  /**
   * When true and drift is detected, POST a summary to the Discord webhook in
   * `DISCORD_WEBHOOK_URL` (when non-empty). Default false — the CLI and tests
   * stay side-effect-free; only the prod server startup opts in.
   */
  notify?: boolean;
}

/** Normalize an OpenAPI path with `{param}` placeholders to `:param` form. */
function normalizePath(path: string): string {
  return path.replace(/\{([^}]+)\}/g, ":$1");
}

/** TOOL_CONTRACT with each tool's params read from its input schema; a path param is always required. */
function toolContracts(): Record<EndpointKey, ToolContract> {
  const shapes = new Map<string, ZodRawShape>();
  registerSodaxApiTools({
    tool: (name: string, _description: string, shape: ZodRawShape) => shapes.set(name, shape),
    registerTool: (name: string, config: { inputSchema: ZodRawShape }) => shapes.set(name, config.inputSchema),
  } as unknown as McpServer);
  return Object.fromEntries(
    Object.entries(TOOL_CONTRACT).map(([key, entry]) => {
      const shape = shapes.get(entry.tool) ?? {};
      const params = Object.keys(shape).filter(name => name !== "format");
      const pathParams = [...key.matchAll(/:(\w+)/g)].map(([, name]) => name);
      const requiredParams = entry.requiredParams ?? [
        ...new Set([...params.filter(name => !shape[name].isOptional()), ...pathParams]),
      ];
      return [key, { ...entry, params, requiredParams }];
    }),
  );
}

/**
 * Run all drift sub-checks. Logs to stderr; returns a structured report
 * so callers (CLI vs. startup) can decide how to react.
 */
export async function checkApiDrift(options: DriftCheckOptions = {}): Promise<DriftReport> {
  const emptyReport: DriftReport = {
    checked: false,
    hasDrift: false,
    summary: {
      totalEndpoints: 0,
      endpointGaps: 0,
      routeGaps: 0,
      paramGaps: 0,
      requiredGaps: 0,
      fieldGaps: 0,
      uncovered: 0,
    },
    details: `${SODAX_API_BASE_URL}/docs-json couldn't be read, so nothing was checked.`,
  };

  // A called API's spec failing skips only its routes, not the data-API check.
  const bases = Object.keys(CALLED_ROUTES);
  const calledReads = Promise.allSettled(bases.map(readSpec));
  let spec: OpenApiSpec;
  try {
    spec = await readSpec(SODAX_API_BASE_URL);
  } catch (error) {
    logger.warn({ err: error, "drift.base": SODAX_API_BASE_URL }, "API drift check could not read an OpenAPI spec");
    return emptyReport;
  }

  const components = spec.components?.schemas;
  const contracts = toolContracts();

  // ── 1. Endpoint coverage ──────────────────────────────────────────────
  const endpointGaps: EndpointKey[] = [];
  const coveredKeys: EndpointKey[] = [];

  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const method of Object.keys(methods)) {
      const key: EndpointKey = `${method.toUpperCase()} ${normalizePath(path)}`;
      if (contracts[key]) coveredKeys.push(key);
      else endpointGaps.push(key);
    }
  }

  // ── 2 & 3. Param + required drift ─────────────────────────────────────
  const paramIssues: DriftIssue[] = [];
  const requiredIssues: DriftIssue[] = [];
  const fieldIssues: DriftIssue[] = [];
  const uncovered: EndpointKey[] = [];

  for (const key of coveredKeys) {
    const [method, path] = key.split(" ");
    const op = spec.paths[restoreOpenApiPath(path, spec.paths)]?.[method.toLowerCase()];
    if (!op) continue;

    const contract = contracts[key];
    const specParams = (op.parameters ?? []).filter(p => p.in === "query" || p.in === "path");
    const specParamNames = specParams.map(p => p.name);
    const specRequiredNames = specParams.filter(p => p.required === true).map(p => p.name);

    // Param drift: fields in spec but not in contract = tool missing params
    //              fields in contract but not in spec = tool has stale params
    const paramDiff = diff(contract.params, specParamNames);
    for (const name of paramDiff.missing) {
      paramIssues.push({
        endpoint: key,
        kind: "param-missing",
        detail: `spec has param "${name}" not in tool "${contract.tool}"`,
      });
    }
    const allowExtra = new Set(contract.allowToolExtra ?? []);
    for (const name of paramDiff.extra) {
      if (allowExtra.has(name)) continue;
      paramIssues.push({
        endpoint: key,
        kind: "param-extra",
        detail: `tool "${contract.tool}" declares param "${name}" not in spec`,
      });
    }

    // Required drift: only flag "spec requires X but tool doesn't" (the
    // stricter direction). The opposite — tool requires X but spec doesn't
    // — is a tool bug, so flag that too.
    const requiredDiff = diff(contract.requiredParams, specRequiredNames);
    for (const name of requiredDiff.missing) {
      // Only log as required-drift if the param itself exists on the tool —
      // otherwise the param-missing issue above already covers it.
      if (contract.params.includes(name)) {
        requiredIssues.push({
          endpoint: key,
          kind: "required-missing",
          detail: `spec requires "${name}" but tool "${contract.tool}" declares it optional`,
        });
      }
    }
    for (const name of requiredDiff.extra) {
      if (specParamNames.includes(name)) {
        requiredIssues.push({
          endpoint: key,
          kind: "required-extra",
          detail: `tool "${contract.tool}" requires "${name}" but spec marks it optional`,
        });
      }
    }

    // ── 4. Response field drift ─────────────────────────────────────────
    if (contract.responseFields === undefined) {
      uncovered.push(key);
      continue;
    }

    const responseSchema = op.responses?.["200"]?.content?.["application/json"]?.schema;
    const resolved = resolveResponseFields(responseSchema, components);

    if (resolved.kind !== "object") {
      // Contract expects fields but spec doesn't declare an object schema —
      // count that itself as drift.
      fieldIssues.push({
        endpoint: key,
        kind: "field-extra",
        detail: `contract expects fields [${contract.responseFields.join(", ")}] but spec response is ${resolved.kind}`,
      });
      continue;
    }

    const fieldDiff = diff(contract.responseFields, resolved.fields);
    for (const name of fieldDiff.missing) {
      fieldIssues.push({
        endpoint: key,
        kind: "field-missing",
        detail: `spec response has field "${name}" not in contract for "${contract.tool}"`,
      });
    }
    for (const name of fieldDiff.extra) {
      fieldIssues.push({
        endpoint: key,
        kind: "field-extra",
        detail: `contract expects field "${name}" not in spec response for "${contract.tool}"`,
      });
    }
  }

  // ── 5. Called routes ──────────────────────────────────────────────────
  const routeGaps: EndpointKey[] = [];
  const unread: string[] = [];
  let calledTotal = 0;
  for (const [i, read] of (await calledReads).entries()) {
    const base = bases[i];
    if (read.status === "rejected") {
      logger.warn({ err: read.reason, "drift.base": base }, "API drift check could not read an OpenAPI spec");
      unread.push(base);
      continue;
    }
    const called = checkCalledRoutes(read.value, CALLED_ROUTES[base]);
    routeGaps.push(...called.routeGaps);
    requiredIssues.push(...called.requiredIssues);
    calledTotal += Object.keys(CALLED_ROUTES[base]).length;
  }

  // ── Output ────────────────────────────────────────────────────────────
  const checked = unread.length === 0;
  const total = coveredKeys.length + endpointGaps.length + calledTotal;

  const issueCount =
    endpointGaps.length + routeGaps.length + paramIssues.length + requiredIssues.length + fieldIssues.length;
  const hasDrift = issueCount > 0;

  const summary: DriftReport["summary"] = {
    totalEndpoints: total,
    endpointGaps: endpointGaps.length,
    routeGaps: routeGaps.length,
    paramGaps: paramIssues.length,
    requiredGaps: requiredIssues.length,
    fieldGaps: fieldIssues.length,
    uncovered: uncovered.length,
  };

  const details = buildDriftReportText(unread, endpointGaps, routeGaps, paramIssues, requiredIssues, fieldIssues);
  if (hasDrift) {
    // One record, the issues in it, so a boot with drift is one warning.
    logger.warn({ "drift.issues": issueCount, "drift.endpoints": total, details }, "API drift found");
  } else if (checked) {
    logger.info({ "drift.endpoints": total, "drift.uncovered": uncovered.length }, "API drift check passed");
  }

  if (uncovered.length > 0) {
    // The service returns a primitive, a map or no schema for these.
    logger.info(
      { "drift.uncovered": uncovered.length, "drift.uncovered_endpoints": uncovered.join(", ") },
      "Endpoints without a response-field drift check",
    );
  }

  // ── Runtime notification (prod server startup only) ─────────────────────
  if (options.notify && hasDrift) {
    const delivered = await postToDiscord({
      username: "Drift Watcher",
      content: buildDiscordContent(summary, details),
    });
    if (delivered) logger.info("Posted the API drift summary to Discord");
  }

  return { checked, hasDrift, summary, details };
}

/** A spec with paths, or a throw: a stub is not a clean bill. */
async function readSpec(base: string): Promise<OpenApiSpec> {
  const spec = await fetchJson<OpenApiSpec>(`${base}/docs-json`, { timeout: 10000 });
  if (!spec?.paths || Object.keys(spec.paths).length === 0) throw new Error(`${base}/docs-json lists no paths`);
  return spec;
}

/** The called routes missing from `spec`, and those whose required inputs differ from the recorded ones. */
function checkCalledRoutes(
  spec: OpenApiSpec,
  routes: Record<EndpointKey, string[]>,
): { routeGaps: EndpointKey[]; requiredIssues: DriftIssue[] } {
  const routeGaps: EndpointKey[] = [];
  const requiredIssues: DriftIssue[] = [];
  for (const [key, recorded] of Object.entries(routes)) {
    const [method, path] = key.split(" ");
    const op = spec.paths[restoreOpenApiPath(path, spec.paths)]?.[method.toLowerCase()];
    if (!op) {
      routeGaps.push(key);
      continue;
    }
    const required = [
      ...(op.parameters ?? []).filter(p => (p.in === "query" || p.in === "path") && p.required).map(p => p.name),
      ...requiredFields(op.requestBody?.content?.["application/json"]?.schema, spec.components?.schemas),
    ];
    const { missing, extra } = diff(recorded, required);
    for (const name of missing) {
      requiredIssues.push({ endpoint: key, kind: "required-missing", detail: `spec now requires "${name}"` });
    }
    for (const name of extra) {
      requiredIssues.push({ endpoint: key, kind: "required-extra", detail: `spec no longer requires "${name}"` });
    }
  }
  return { routeGaps, requiredIssues };
}

/**
 * Given a normalized path like `/config/hub/:chainId/assets`, find the
 * matching raw key (`/config/hub/{chainId}/assets`) in the spec's paths
 * object so we can index back into it.
 */
function restoreOpenApiPath(normalized: string, paths: OpenApiSpec["paths"]): string {
  for (const raw of Object.keys(paths)) {
    if (normalizePath(raw) === normalized) return raw;
  }
  return normalized;
}

/** The unread specs and drift issues as plain text, for the log record, the CLI and the Discord fenced block. */
function buildDriftReportText(
  unread: string[],
  endpointGaps: EndpointKey[],
  routeGaps: EndpointKey[],
  paramIssues: DriftIssue[],
  requiredIssues: DriftIssue[],
  fieldIssues: DriftIssue[],
): string {
  const lines = unread.map(base => `${base}/docs-json couldn't be read, so its called routes were not checked.`);
  if (endpointGaps.length > 0) {
    lines.push(`Endpoint coverage — ${endpointGaps.length} endpoint(s) have no MCP tool:`);
    for (const key of endpointGaps) lines.push(`  - ${key}`);
    lines.push("  → Add a tool in src/tools/sodaxApi.ts and a contract entry in src/services/apiDriftContract.ts");
  }
  if (routeGaps.length > 0) {
    lines.push(`Called routes — ${routeGaps.length} route(s) the MCP calls are not in their API's spec:`);
    for (const key of routeGaps) lines.push(`  - ${key}`);
    lines.push(
      "  → Fix the client in src/services/{bridge,leverage,shared/intent} and CALLED_ROUTES in apiDriftContract.ts",
    );
  }
  if (paramIssues.length > 0) {
    lines.push(`Param drift — ${paramIssues.length} issue(s):`);
    for (const issue of paramIssues) lines.push(`  - ${issue.endpoint}: ${issue.detail}`);
  }
  if (requiredIssues.length > 0) {
    lines.push(`Required-flag drift — ${requiredIssues.length} issue(s):`);
    for (const issue of requiredIssues) lines.push(`  - ${issue.endpoint}: ${issue.detail}`);
  }
  if (fieldIssues.length > 0) {
    lines.push(`Response-field drift — ${fieldIssues.length} issue(s):`);
    for (const issue of fieldIssues) lines.push(`  - ${issue.endpoint}: ${issue.detail}`);
  }
  return lines.join("\n");
}

/**
 * Compose the Discord message: a short summary + per-sub-check breakdown,
 * then the full report inside a fenced block. The report body is truncated so
 * the whole payload stays within `DISCORD_CONTENT_LIMIT`.
 */
function buildDiscordContent(summary: DriftReport["summary"], reportText: string): string {
  const issueCount =
    summary.endpointGaps + summary.routeGaps + summary.paramGaps + summary.requiredGaps + summary.fieldGaps;
  const header = [
    "**⚠️ API Drift Detected**",
    `${issueCount} issue(s) across ${summary.totalEndpoints} endpoint(s)`,
    "",
    `• Endpoint coverage: ${summary.endpointGaps}`,
    `• Called routes: ${summary.routeGaps}`,
    `• Param drift: ${summary.paramGaps}`,
    `• Required-flag drift: ${summary.requiredGaps}`,
    `• Response-field drift: ${summary.fieldGaps}`,
  ].join("\n");

  const fenceOpen = "\n```\n";
  const fenceClose = "\n```";
  const truncationMarker = "\n… (report truncated)";
  const budget = DISCORD_CONTENT_LIMIT - header.length - fenceOpen.length - fenceClose.length;

  let body = reportText;
  if (body.length > budget) {
    body = `${body.slice(0, Math.max(0, budget - truncationMarker.length))}${truncationMarker}`;
  }
  return `${header}${fenceOpen}${body}${fenceClose}`;
}
