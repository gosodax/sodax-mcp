/**
 * API Drift Check
 *
 * Fetches the live OpenAPI specs from the SODAX APIs at startup (and on demand
 * via `pnpm check:drift`) and compares them to what each MCP tool claims to
 * expose. Six sub-checks run:
 *
 *   1. Endpoint coverage   — every spec path has a registered tool, or is
 *                             listed as left without one
 *   2. Data-API routes     — every route the tools and the server read is in
 *                             the spec and needs no API key
 *   3. Param drift         — spec's query + path params match the tool's
 *   4. Required-flag drift — spec's required params match the tool's
 *   5. Response-field drift — spec's 200 response fields match the tool's
 *                             frozen contract (only for endpoints whose
 *                             service returns a typed shape)
 *   6. Called routes       — every swap/bridge/leverage-yield route the MCP
 *                             calls is in its API's spec and takes what it did
 *
 * Each difference is breaking (a call we make fails, or a field we list is
 * gone) or news (something new, or an input that became optional). Only a
 * breaking one fails the CLI and is posted.
 *
 * The endpoints and routes live in `apiDriftContract.ts`; a tool's params and
 * required flags are read from its input schema.
 *
 * The CLI entrypoint (`src/scripts/checkDrift.ts`) exits non-zero on breaking drift or when a spec can't be read;
 * the startup call in `src/index.ts` is fire-and-forget and never throws.
 *
 * When called with `{ notify: true }` (prod server startup only) and breaking
 * drift is detected, a summary is POSTed to `DISCORD_WEBHOOK_URL` if that env var is
 * non-empty. The CLI path passes `notify: false` so `pnpm check:drift` stays
 * side-effect-free; an empty/unset webhook (staging) means no network call.
 * The notifier catches and logs its own errors — it never crashes the server.
 */

import { SODAX_API_BASE_URL } from "../constants.js";
import { registerSodaxApiTools } from "../tools/sodaxApi.js";
import { type OpenApiSchema, bodyFields, diff, requiredFields, resolveResponseFields } from "./apiDriftCheckUtils.js";
import {
  CALLED_DATA_ROUTES,
  CALLED_ROUTES,
  type ContractEntry,
  type EndpointKey,
  NOT_WRAPPED,
  TOOL_CONTRACT,
} from "./apiDriftContract.js";
import { DISCORD_CONTENT_LIMIT, postToDiscord } from "./discord.js";
import { fetchJson } from "./http.js";
import { logger } from "./logger.js";
import { recordTools } from "./toolRegistry.js";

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

/** The keys a call needs, any one entry of them enough: an empty entry means none is needed. */
type OpenApiSecurity = Record<string, string[]>[];

interface OpenApiOperation {
  parameters?: OpenApiParameter[];
  /** Overrides the spec's. */
  security?: OpenApiSecurity;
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
  security?: OpenApiSecurity;
  components?: {
    schemas?: Record<string, OpenApiSchema>;
  };
}

interface DriftIssue {
  endpoint: EndpointKey;
  kind: "endpoint" | "route" | "key" | "param" | "required" | "field";
  /** A call we make fails, or a field we list is gone. Otherwise it is news. */
  breaking: boolean;
  detail: string;
}

export interface DriftReport {
  /** False when a spec couldn't be read: the data API's skips everything, a called API's only its routes. */
  checked: boolean;
  /** Any difference, news included. */
  hasDrift: boolean;
  hasBreaking: boolean;
  summary: {
    totalEndpoints: number;
    endpointGaps: number;
    /** Routes the MCP reads or calls that are missing from their API's spec. */
    routeGaps: number;
    /** Data-API routes that now ask for a key: the tools read them without one. */
    keyGaps: number;
    paramGaps: number;
    requiredGaps: number;
    fieldGaps: number;
    uncovered: number;
  };
  /** The specs that couldn't be read, then what breaks, then the news, one per line; empty when all is clean. */
  details: string;
}

export interface DriftCheckOptions {
  /**
   * When true and breaking drift is detected, POST a summary to the Discord webhook in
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
export function toolContracts(): Record<EndpointKey, ToolContract> {
  const shapes = recordTools([registerSodaxApiTools]);
  return Object.fromEntries(
    Object.entries(TOOL_CONTRACT).map(([key, entry]) => {
      const shape = shapes[entry.tool] ?? {};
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
    hasBreaking: false,
    summary: {
      totalEndpoints: 0,
      endpointGaps: 0,
      routeGaps: 0,
      keyGaps: 0,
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

  const issues: DriftIssue[] = [];

  // ── 1. Endpoint coverage ──────────────────────────────────────────────
  const specKeys = Object.entries(spec.paths).flatMap(([path, methods]) =>
    Object.keys(methods).map((method): EndpointKey => `${method.toUpperCase()} ${normalizePath(path)}`),
  );
  const known = new Set([...Object.keys(contracts), ...CALLED_DATA_ROUTES, ...NOT_WRAPPED]);
  for (const key of specKeys) {
    if (known.has(key)) continue;
    issues.push({
      endpoint: key,
      kind: "endpoint",
      breaking: false,
      detail: "no MCP tool. Add one in src/tools/sodaxApi.ts, or list it in NOT_WRAPPED in apiDriftContract.ts",
    });
  }

  // ── 2. Data-API routes ────────────────────────────────────────────────
  const uncovered: EndpointKey[] = [];
  for (const key of [...Object.keys(contracts), ...CALLED_DATA_ROUTES]) {
    const op = operation(spec, key);
    if (!op) {
      issues.push(missingRoute(key));
      continue;
    }
    if (needsKey(op.security ?? spec.security)) {
      issues.push({
        endpoint: key,
        kind: "key",
        breaking: true,
        detail: "spec now asks for an API key, and this server reads it without one",
      });
    }
    const contract = contracts[key];
    if (!contract) continue;

    // ── 3 & 4. Param + required drift ───────────────────────────────────
    const specParams = (op.parameters ?? []).filter(p => p.in === "query" || p.in === "path");
    const specParamNames = specParams.map(p => p.name);
    const specRequiredNames = specParams.filter(p => p.required === true).map(p => p.name);

    // Param drift: fields in spec but not in contract = tool missing params
    //              fields in contract but not in spec = tool has stale params
    const paramDiff = diff(contract.params, specParamNames);
    for (const name of paramDiff.missing) {
      issues.push({
        endpoint: key,
        kind: "param",
        breaking: specRequiredNames.includes(name),
        detail: `spec has param "${name}" not in tool "${contract.tool}"`,
      });
    }
    const allowExtra = new Set(contract.allowToolExtra ?? []);
    for (const name of paramDiff.extra) {
      if (allowExtra.has(name)) continue;
      issues.push({
        endpoint: key,
        kind: "param",
        breaking: true,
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
        issues.push({
          endpoint: key,
          kind: "required",
          breaking: true,
          detail: `spec requires "${name}" but tool "${contract.tool}" declares it optional`,
        });
      }
    }
    for (const name of requiredDiff.extra) {
      if (specParamNames.includes(name)) {
        issues.push({
          endpoint: key,
          kind: "required",
          breaking: false,
          detail: `tool "${contract.tool}" requires "${name}" but spec marks it optional`,
        });
      }
    }

    // ── 5. Response field drift ─────────────────────────────────────────
    if (contract.responseFields === undefined) {
      uncovered.push(key);
      continue;
    }

    const responseSchema = op.responses?.["200"]?.content?.["application/json"]?.schema;
    const resolved = resolveResponseFields(responseSchema, components);

    if (resolved.kind !== "object") {
      // Contract expects fields but spec doesn't declare an object schema —
      // count that itself as drift.
      issues.push({
        endpoint: key,
        kind: "field",
        breaking: true,
        detail: `contract expects fields [${contract.responseFields.join(", ")}] but spec response is ${resolved.kind}`,
      });
      continue;
    }

    const fieldDiff = diff(contract.responseFields, resolved.fields);
    for (const name of fieldDiff.missing) {
      issues.push({
        endpoint: key,
        kind: "field",
        breaking: false,
        detail: `spec response has field "${name}" not in contract for "${contract.tool}"`,
      });
    }
    for (const name of fieldDiff.extra) {
      issues.push({
        endpoint: key,
        kind: "field",
        breaking: true,
        detail: `contract expects field "${name}" not in spec response for "${contract.tool}"`,
      });
    }
  }

  // ── 6. Called routes ──────────────────────────────────────────────────
  const unread: string[] = [];
  let calledTotal = 0;
  for (const [i, read] of (await calledReads).entries()) {
    const base = bases[i];
    if (read.status === "rejected") {
      logger.warn({ err: read.reason, "drift.base": base }, "API drift check could not read an OpenAPI spec");
      unread.push(base);
      continue;
    }
    issues.push(...checkCalledRoutes(read.value, CALLED_ROUTES[base]));
    calledTotal += Object.keys(CALLED_ROUTES[base]).length;
  }

  // ── Output ────────────────────────────────────────────────────────────
  const checked = unread.length === 0;
  const total = specKeys.length + calledTotal;

  const hasDrift = issues.length > 0;
  const hasBreaking = issues.some(issue => issue.breaking);
  const count = (kind: DriftIssue["kind"]) => issues.filter(issue => issue.kind === kind).length;

  const summary: DriftReport["summary"] = {
    totalEndpoints: total,
    endpointGaps: count("endpoint"),
    routeGaps: count("route"),
    keyGaps: count("key"),
    paramGaps: count("param"),
    requiredGaps: count("required"),
    fieldGaps: count("field"),
    uncovered: uncovered.length,
  };

  const details = buildDriftReportText(unread, issues);
  if (hasDrift) {
    // One record, the issues in it, so a boot with drift is one warning.
    logger.warn(
      { "drift.issues": issues.length, "drift.breaking": hasBreaking, "drift.endpoints": total, details },
      "API drift found",
    );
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
  if (options.notify && hasBreaking) {
    const delivered = await postToDiscord({
      username: "Drift Watcher",
      content: buildDiscordContent(summary, details),
    });
    if (delivered) logger.info("Posted the API drift summary to Discord");
  }

  return { checked, hasDrift, hasBreaking, summary, details };
}

/** A spec with paths, or a throw: a stub is not a clean bill. */
async function readSpec(base: string): Promise<OpenApiSpec> {
  const spec = await fetchJson<OpenApiSpec>(`${base}/docs-json`, { timeout: 10000 });
  if (!spec?.paths || Object.keys(spec.paths).length === 0) throw new Error(`${base}/docs-json lists no paths`);
  return spec;
}

/** The called routes missing from `spec`, and the inputs it requires or takes differently from the recorded ones. */
function checkCalledRoutes(spec: OpenApiSpec, routes: Record<EndpointKey, string[]>): DriftIssue[] {
  const issues: DriftIssue[] = [];
  for (const [key, recorded] of Object.entries(routes)) {
    const op = operation(spec, key);
    if (!op) {
      issues.push(missingRoute(key));
      continue;
    }
    const params = (op.parameters ?? []).filter(p => p.in === "query" || p.in === "path");
    const body = op.requestBody?.content?.["application/json"]?.schema;
    const required = [
      ...params.filter(p => p.required).map(p => p.name),
      ...requiredFields(body, spec.components?.schemas),
    ];
    const taken = new Set([...params.map(p => p.name), ...bodyFields(body, spec.components?.schemas)]);
    const optional = recorded.filter(name => name.endsWith("?")).map(name => name.slice(0, -1));
    const { missing, extra } = diff(
      recorded.filter(name => !name.endsWith("?")),
      required,
    );
    for (const name of missing) {
      issues.push({ endpoint: key, kind: "required", breaking: true, detail: `spec now requires "${name}"` });
    }
    const gone = optional.filter(name => !taken.has(name));
    for (const name of [...extra, ...gone]) {
      const stillTaken = taken.has(name);
      const detail = `spec no longer ${stillTaken ? "requires" : "takes"} "${name}"`;
      issues.push({ endpoint: key, kind: "required", breaking: !stillTaken, detail });
    }
  }
  return issues;
}

function missingRoute(key: EndpointKey): DriftIssue {
  return {
    endpoint: key,
    kind: "route",
    breaking: true,
    detail: "this server calls it, and its API's spec no longer lists it",
  };
}

function needsKey(security: OpenApiSecurity = []): boolean {
  return security.length > 0 && security.every(entry => Object.keys(entry).length > 0);
}

function operation(spec: OpenApiSpec, key: EndpointKey): OpenApiOperation | undefined {
  const [method, path] = key.split(" ");
  return spec.paths[restoreOpenApiPath(path, spec.paths)]?.[method.toLowerCase()];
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
function buildDriftReportText(unread: string[], issues: DriftIssue[]): string {
  const lines = unread.map(base => `${base}/docs-json couldn't be read, so its called routes were not checked.`);
  const list = (title: string, breaking: boolean) => {
    const found = issues.filter(issue => issue.breaking === breaking);
    if (found.length === 0) return;
    lines.push(`${title} — ${found.length} issue(s):`);
    for (const issue of found) lines.push(`  - ${issue.endpoint}: ${issue.detail}`);
  };
  list("Breaking", true);
  list("News, nothing to fix now", false);
  return lines.join("\n");
}

/**
 * Compose the Discord message: a short summary + per-sub-check breakdown,
 * then the full report inside a fenced block. The report body is truncated so
 * the whole payload stays within `DISCORD_CONTENT_LIMIT`.
 */
function buildDiscordContent(summary: DriftReport["summary"], reportText: string): string {
  const { endpointGaps, routeGaps, keyGaps, paramGaps, requiredGaps, fieldGaps } = summary;
  const issueCount = endpointGaps + routeGaps + keyGaps + paramGaps + requiredGaps + fieldGaps;
  const header = [
    "**⚠️ API Drift Detected**",
    `${issueCount} issue(s) across ${summary.totalEndpoints} endpoint(s)`,
    "",
    `• Endpoint coverage: ${summary.endpointGaps}`,
    `• Called routes: ${summary.routeGaps}`,
    `• Routes that now need a key: ${summary.keyGaps}`,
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
