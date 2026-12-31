import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Partial: loading the tools loads the API client, which registers its route templates.
vi.mock("./http.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./http.js")>()),
  fetchJson: vi.fn(),
}));

import {
  SODAX_API_BASE_URL,
  SODAX_BRIDGE_BASE_URL,
  SODAX_LEVERAGE_BASE_URL,
  SODAX_SWAPS_BASE_URL,
} from "../constants.js";
import { checkApiDrift, toolContracts } from "./apiDriftCheck.js";
import { diff, requiredFields, resolveResponseFields } from "./apiDriftCheckUtils.js";
import { CALLED_DATA_ROUTES, CALLED_ROUTES, NOT_WRAPPED } from "./apiDriftContract.js";
import { HttpError, fetchJson } from "./http.js";
import { logger } from "./logger.js";

const mockFetchJson = vi.mocked(fetchJson);

/** The names in a CALLED_ROUTES entry: those its spec requires, and those it only takes (`?`). */
const requiredOf = (inputs: string[]) => inputs.filter(name => !name.endsWith("?"));
const optionalOf = (inputs: string[]) => inputs.filter(name => name.endsWith("?")).map(name => name.slice(0, -1));

/** A spec listing `routes` with the inputs CALLED_ROUTES records: GET ones as query params, others a body. */
function specOf(routes: Record<string, string[]>) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [key, inputs] of Object.entries(routes)) {
    const [method, path] = key.split(" ");
    const required = requiredOf(inputs);
    const names = [...required, ...optionalOf(inputs)];
    const properties = Object.fromEntries(names.map(name => [name, {}]));
    paths[path] = {
      ...paths[path],
      [method.toLowerCase()]:
        method === "GET"
          ? { parameters: names.map(name => ({ name, in: "query", required: required.includes(name) })) }
          : { requestBody: { content: { "application/json": { schema: { type: "object", required, properties } } } } },
    };
  }
  return { paths };
}

/** A data-API spec that matches the tools: every route they wrap, with its params and response fields. */
function cleanDataPaths(): Record<string, Record<string, unknown>> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [key, contract] of Object.entries(toolContracts())) {
    const path = key.split(" ")[1];
    const params = contract.params.filter(name => !contract.allowToolExtra?.includes(name));
    paths[path.replace(/:(\w+)/g, "{$1}")] = {
      get: {
        parameters: params.map(name => ({
          name,
          in: path.includes(`:${name}`) ? "path" : "query",
          required: contract.requiredParams.includes(name),
        })),
        ...(contract.responseFields && responds(contract.responseFields)),
      },
    };
  }
  for (const key of CALLED_DATA_ROUTES) paths[key.split(" ")[1]] = { get: {} };
  return paths;
}

/** A 200 response with these fields. */
const responds = (fields: string[]) => ({
  responses: {
    "200": {
      content: {
        "application/json": {
          schema: { type: "object", properties: Object.fromEntries(fields.map(name => [name, { type: "string" }])) },
        },
      },
    },
  },
});

/**
 * Serves the data API's clean spec with the paths of `be` in place of its own (`{}` removes a route), and a matching
 * spec per called API unless `called[base]` replaces it; "fail" or an Error throws. A `be` without paths is served as is.
 */
function serve(be: unknown, called: Record<string, unknown> = {}) {
  const changed = (be as { paths?: object }).paths;
  const isChange = changed && Object.keys(changed).length > 0;
  const specs: Record<string, unknown> = {
    [SODAX_API_BASE_URL]: isChange ? { ...(be as object), paths: { ...cleanDataPaths(), ...changed } } : be,
  };
  for (const [base, routes] of Object.entries(CALLED_ROUTES)) specs[base] = called[base] ?? specOf(routes);
  mockFetchJson.mockImplementation(async url => {
    const spec = specs[url.replace(/\/docs-json$/, "")];
    if (spec === "fail") throw new Error("network down");
    if (spec instanceof Error) throw spec;
    return spec;
  });
}

describe("resolveResponseFields", () => {
  it("returns object kind with field names for an inline object schema", () => {
    const result = resolveResponseFields(
      { type: "object", properties: { foo: { type: "string" }, bar: { type: "number" } } },
      undefined,
    );
    expect(result).toEqual({ kind: "object", fields: ["foo", "bar"] });
  });

  it("resolves a $ref to the referenced component's fields", () => {
    const components = {
      Pet: { type: "object", properties: { name: { type: "string" }, age: { type: "number" } } },
    };
    const result = resolveResponseFields({ $ref: "#/components/schemas/Pet" }, components);
    expect(result).toEqual({ kind: "object", fields: ["name", "age"] });
  });

  it("descends into array items to expose item fields", () => {
    const result = resolveResponseFields(
      {
        type: "array",
        items: { type: "object", properties: { id: { type: "string" } } },
      },
      undefined,
    );
    expect(result).toEqual({ kind: "object", fields: ["id"] });
  });

  it("returns primitive kind for primitive schemas", () => {
    expect(resolveResponseFields({ type: "string" }, undefined)).toEqual({ kind: "primitive" });
    expect(resolveResponseFields({ type: "number" }, undefined)).toEqual({ kind: "primitive" });
  });

  it("returns map kind for objects with additionalProperties (dynamic maps)", () => {
    const result = resolveResponseFields({ type: "object", additionalProperties: { type: "string" } }, undefined);
    expect(result).toEqual({ kind: "map" });
  });

  it("returns unknown kind for undefined or unrecognized schemas", () => {
    expect(resolveResponseFields(undefined, undefined)).toEqual({ kind: "unknown" });
    expect(resolveResponseFields({}, undefined)).toEqual({ kind: "unknown" });
  });
});

describe("diff", () => {
  it("returns missing for items in actual but not expected", () => {
    expect(diff(["a", "b"], ["a", "b", "c"])).toEqual({ missing: ["c"], extra: [] });
  });

  it("returns extra for items in expected but not actual", () => {
    expect(diff(["a", "b", "c"], ["a"])).toEqual({ missing: [], extra: ["b", "c"] });
  });

  it("returns both missing and extra when sets diverge in both directions", () => {
    expect(diff(["a", "b"], ["b", "c"])).toEqual({ missing: ["c"], extra: ["a"] });
  });

  it("returns empty arrays when sets match", () => {
    expect(diff(["a", "b"], ["a", "b"])).toEqual({ missing: [], extra: [] });
  });
});

describe("requiredFields", () => {
  it("reads an inline schema's required list", () => {
    expect(requiredFields({ type: "object", required: ["a", "b"] }, undefined)).toEqual(["a", "b"]);
  });

  it("reads the required list through a $ref", () => {
    const components = { Dto: { type: "object", required: ["a"] } };
    expect(requiredFields({ $ref: "#/components/schemas/Dto" }, components)).toEqual(["a"]);
  });

  it("returns [] without a schema or a required list", () => {
    expect(requiredFields(undefined, undefined)).toEqual([]);
    expect(requiredFields({ type: "object" }, undefined)).toEqual([]);
  });
});

describe("checkApiDrift", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mockFetchJson.mockReset();
  });

  it("returns hasDrift: true when the spec exposes an endpoint not in TOOL_CONTRACT", async () => {
    serve({
      paths: {
        "/some/unknown/endpoint": { get: {} },
      },
    });

    const report = await checkApiDrift();

    expect(report.hasDrift).toBe(true);
    expect(report.summary.endpointGaps).toBe(1);
  });

  it("logs the issues as one warning, not a record per line", async () => {
    const warn = vi.spyOn(logger, "warn");
    serve({ paths: { "/some/unknown/endpoint": { get: {} } } });

    const report = await checkApiDrift();

    expect(report.details).toContain("  - GET /some/unknown/endpoint");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatchObject({ details: report.details });
  });

  it("returns hasDrift: true when spec params disagree with the tool contract", async () => {
    // `/config/all` is in TOOL_CONTRACT with params: []; injecting a param triggers drift.
    serve({
      paths: {
        "/config/all": {
          get: {
            parameters: [{ name: "rogueParam", in: "query", required: false }],
          },
        },
      },
    });

    const report = await checkApiDrift();

    expect(report.hasDrift).toBe(true);
    expect(report.summary.paramGaps).toBeGreaterThanOrEqual(1);
  });

  it("returns hasDrift: false when fetching the spec fails (fire-and-forget contract)", async () => {
    serve("fail");

    const report = await checkApiDrift();

    expect(report.checked).toBe(false);
    expect(report.hasDrift).toBe(false);
    expect(report.summary.totalEndpoints).toBe(0);
    expect(report.details).toBe(`${SODAX_API_BASE_URL}/docs-json couldn't be read, so nothing was checked.`);
  });

  it.each([{ openapi: "3.0.0" }, { openapi: "3.0.0", paths: {} }])(
    "returns checked: false for a spec without paths: %j",
    async spec => {
      serve(spec);

      const report = await checkApiDrift();

      expect(report.checked).toBe(false);
      expect(report.hasDrift).toBe(false);
    },
  );

  it("suppresses param-extra issues for params listed in allowToolExtra", async () => {
    // `/config/hub/assets` has params: ["chainId"] and allowToolExtra: ["chainId"].
    // Spec declaring no params would normally flag chainId as an extra — allowToolExtra suppresses that.
    serve({
      paths: {
        "/config/hub/assets": {
          get: { parameters: [] },
        },
      },
    });

    const report = await checkApiDrift();

    expect(report.checked).toBe(true);
    expect(report.hasDrift).toBe(false);
    expect(report.summary.paramGaps).toBe(0);
  });

  it("still flags param-extra on endpoints without allowToolExtra (control case)", async () => {
    // `/config/hub/:chainId/assets` declares chainId as a param with no allowToolExtra.
    // Spec without that param should flag drift, confirming the suppression is targeted.
    serve({
      paths: {
        "/config/hub/{chainId}/assets": {
          get: { parameters: [] },
        },
      },
    });

    const report = await checkApiDrift();

    expect(report.hasDrift).toBe(true);
    expect(report.summary.paramGaps).toBeGreaterThanOrEqual(1);
  });

  describe("params read from the tool schemas", () => {
    const param = (name: string, where: "query" | "path", required: boolean) => ({ name, in: where, required });

    it("reads a tool's params and required flags from its input schema", async () => {
      serve({
        paths: {
          "/intent/tx/{txHash}": { get: { parameters: [param("txHash", "path", true)] } },
          "/solver/intents/{intentHash}": {
            get: { parameters: [param("intentHash", "path", true), param("includeAll", "query", false)] },
          },
        },
      });

      const report = await checkApiDrift();

      expect(report.summary.paramGaps).toBe(0);
      expect(report.summary.requiredGaps).toBe(0);
    });

    it("flags a param the tool requires but the spec marks optional", async () => {
      const optional = ["limit", "offset", "fromBlock", "toBlock"].map(name => param(name, "query", false));
      serve({
        paths: {
          "/intent/user/{userAddress}": { get: { parameters: [param("userAddress", "path", false), ...optional] } },
        },
      });

      const report = await checkApiDrift();

      expect(report.summary.paramGaps).toBe(0);
      expect(report.summary.requiredGaps).toBe(1);
      expect(report.details).toContain(
        'GET /intent/user/:userAddress: tool "sodax_get_user_transactions" requires "userAddress" but spec marks it optional',
      );
    });

    it("keeps /solver/volume's required override", async () => {
      serve({
        paths: {
          "/solver/volume": {
            get: { parameters: [param("inputToken", "query", false), param("outputToken", "query", false)] },
          },
        },
      });

      const report = await checkApiDrift();

      expect(report.summary.requiredGaps).toBe(0);
    });
  });

  describe("called routes", () => {
    // A data-API spec without drift, as the allowToolExtra test shows.
    const CLEAN_BE = { paths: { "/config/hub/assets": { get: { parameters: [] } } } };
    const LEVERAGE = CALLED_ROUTES[SODAX_LEVERAGE_BASE_URL];

    it("flags a called route its API's spec no longer lists", async () => {
      const bridge = specOf(CALLED_ROUTES[SODAX_BRIDGE_BASE_URL]);
      delete bridge.paths["/bridge/submit-tx/status"];
      serve(CLEAN_BE, { [SODAX_BRIDGE_BASE_URL]: bridge });

      const report = await checkApiDrift();

      expect(report.hasDrift).toBe(true);
      expect(report.summary.routeGaps).toBe(1);
      expect(report.details).toContain("  - GET /bridge/submit-tx/status");
    });

    it("flags a field a called route's body now requires", async () => {
      const leverage = specOf(LEVERAGE);
      leverage.paths["/leverage-yield/intents/deposit"].post = {
        requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Dto" } } } },
      };
      const inputs = LEVERAGE["POST /leverage-yield/intents/deposit"];
      const properties = Object.fromEntries(optionalOf(inputs).map(name => [name, {}]));
      const Dto = { type: "object", required: [...requiredOf(inputs), "x"], properties };
      serve(CLEAN_BE, { [SODAX_LEVERAGE_BASE_URL]: { ...leverage, components: { schemas: { Dto } } } });

      const report = await checkApiDrift();

      expect(report.hasDrift).toBe(true);
      expect(report.summary.requiredGaps).toBe(1);
      expect(report.details).toContain('POST /leverage-yield/intents/deposit: spec now requires "x"');
    });

    it("flags an input a called route no longer requires", async () => {
      const leverage = specOf(LEVERAGE);
      leverage.paths["/leverage-yield/total-assets"].get = {
        parameters: [{ name: "vault", in: "query", required: false }],
      };
      serve(CLEAN_BE, { [SODAX_LEVERAGE_BASE_URL]: leverage });

      const report = await checkApiDrift();

      expect(report.hasDrift).toBe(true);
      expect(report.summary.requiredGaps).toBe(1);
      expect(report.hasBreaking).toBe(false);
      expect(report.details).toContain('GET /leverage-yield/total-assets: spec no longer requires "vault"');
    });

    it("still checks the data API when a called API's spec can't be read, and fails the run", async () => {
      const warn = vi.spyOn(logger, "warn");
      const down = new HttpError(`HTTP 503 for ${SODAX_BRIDGE_BASE_URL}/docs-json`, 503);
      const leverage = specOf(LEVERAGE);
      delete leverage.paths["/leverage-yield/total-assets"];
      serve(
        { paths: { "/some/unknown/endpoint": { get: {} } } },
        {
          [SODAX_BRIDGE_BASE_URL]: down,
          [SODAX_LEVERAGE_BASE_URL]: leverage,
        },
      );

      const report = await checkApiDrift();

      expect(report.checked).toBe(false);
      expect(report.hasDrift).toBe(true);
      expect(report.summary).toMatchObject({ endpointGaps: 1, routeGaps: 1 });
      const read = [cleanDataPaths(), LEVERAGE, CALLED_ROUTES[SODAX_SWAPS_BASE_URL]];
      expect(report.summary.totalEndpoints).toBe(1 + read.flatMap(routes => Object.keys(routes)).length);
      expect(report.details).toContain(
        `${SODAX_BRIDGE_BASE_URL}/docs-json couldn't be read, so its called routes were not checked.`,
      );
      expect(report.details).toContain("  - GET /some/unknown/endpoint");
      expect(report.details).toContain("  - GET /leverage-yield/total-assets");
      expect(warn).toHaveBeenCalledWith(
        { err: down, "drift.base": SODAX_BRIDGE_BASE_URL },
        "API drift check could not read an OpenAPI spec",
      );
    });

    it("fails the run without drift when only a called API's spec can't be read", async () => {
      serve(CLEAN_BE, { [SODAX_LEVERAGE_BASE_URL]: "fail" });

      const report = await checkApiDrift();

      expect(report.checked).toBe(false);
      expect(report.hasDrift).toBe(false);
      expect(report.details).toBe(
        `${SODAX_LEVERAGE_BASE_URL}/docs-json couldn't be read, so its called routes were not checked.`,
      );
    });

    it("CALLED_ROUTES names every route the swap, bridge and leverage clients call", () => {
      // The path literals in the clients, comments stripped first: a comment may quote a route.
      const calledIn = (...files: string[]) => {
        const paths = files.flatMap(file => {
          const code = readFileSync(new URL(file, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
          return [...code.matchAll(/["'`](\/[a-z][a-z/-]*)(?=["'`?$])/g)].map(match => match[1]);
        });
        return [...new Set(paths)].sort();
      };
      const recorded = (base: string, prefix: string) =>
        [...new Set(Object.keys(CALLED_ROUTES[base]).map(key => key.split(" ")[1].replace(prefix, "")))].sort();

      expect(calledIn("./bridge/bridgeApi.ts")).toEqual(recorded(SODAX_BRIDGE_BASE_URL, "/bridge"));
      expect(calledIn("./swap/swapsApi.ts", "./shared/intent/api.ts")).toEqual(
        recorded(SODAX_SWAPS_BASE_URL, "/swaps"),
      );
      expect(calledIn("./leverage/leverageApi.ts", "./shared/intent/api.ts")).toEqual(
        recorded(SODAX_LEVERAGE_BASE_URL, "/leverage-yield"),
      );
    });
  });
});

describe("what breaks a caller, and what is only news", () => {
  const SWAPS = CALLED_ROUTES[SODAX_SWAPS_BASE_URL];
  const BRIDGE = CALLED_ROUTES[SODAX_BRIDGE_BASE_URL];
  const LIST = "/v2/config/swap/tokens";
  const KEYED = [{ "api-key": [] }];
  /** A wrapped route that takes no params, with one more param or other fields. */
  const volumeStats = (parameters: object[], fields = ["filledCount"]) => ({
    paths: { "/solver/volume/stats": { get: { parameters, ...responds(fields) } } },
  });
  /** The bridge's spec with these inputs as its build's body. */
  const bridgeBuild = (required: string[], optional = ["partnerFee"]) => {
    const spec = specOf(BRIDGE);
    const properties = Object.fromEntries([...required, ...optional].map(name => [name, {}]));
    spec.paths["/bridge/intents"].post = {
      requestBody: { content: { "application/json": { schema: { type: "object", required, properties } } } },
    };
    return { [SODAX_BRIDGE_BASE_URL]: spec };
  };
  const without = (routes: Record<string, string[]>, key: string) =>
    specOf(Object.fromEntries(Object.entries(routes).filter(([route]) => route !== key)));
  const buildInputs = requiredOf(BRIDGE["POST /bridge/intents"]);
  const NO_CHANGE = { paths: { "/partners": cleanDataPaths()["/partners"] } };

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mockFetchJson.mockReset();
  });

  it("finds nothing in specs that match", async () => {
    serve(NO_CHANGE);
    expect(await checkApiDrift()).toMatchObject({ checked: true, hasDrift: false, hasBreaking: false, details: "" });
  });

  it.each<[string, unknown, Record<string, unknown>, string]>([
    ["a wrapped route is gone", { paths: { "/partners": {} } }, {}, "GET /partners: "],
    ["the swap token list is gone", { paths: { [LIST]: {} } }, {}, `GET ${LIST}: `],
    [
      "a called Swaps route is gone",
      NO_CHANGE,
      { [SODAX_SWAPS_BASE_URL]: without(SWAPS, "POST /swaps/quote") },
      "POST /swaps/quote: ",
    ],
    [
      "a wrapped route has a new required param",
      volumeStats([{ name: "x", in: "query", required: true }]),
      {},
      'GET /solver/volume/stats: spec has param "x"',
    ],
    [
      "a param we send is gone",
      { paths: { "/config/hub/{chainId}/assets": { get: { parameters: [] } } } },
      {},
      'declares param "chainId" not in spec',
    ],
    ["a response field we list is gone", volumeStats([], []), {}, '"filledCount" not in spec response'],
    [
      "a wrapped route asks for a key",
      { paths: { "/sodax/total_supply": { get: { security: KEYED } } } },
      {},
      "GET /sodax/total_supply: spec now asks for an API key",
    ],
    [
      "the swap token list asks for a key",
      { paths: { [LIST]: { get: { security: KEYED } } } },
      {},
      `GET ${LIST}: spec now asks for an API key`,
    ],
    ["the whole data API asks for a key", { ...NO_CHANGE, security: KEYED }, {}, "GET /partners: spec now asks for"],
    [
      "a build has a new required input",
      NO_CHANGE,
      bridgeBuild([...buildInputs, "x"]),
      'POST /bridge/intents: spec now requires "x"',
    ],
    [
      "a build no longer takes an input we send",
      NO_CHANGE,
      bridgeBuild(buildInputs.filter(name => name !== "dstAddress")),
      'POST /bridge/intents: spec no longer takes "dstAddress"',
    ],
    [
      "a build no longer takes an optional input we send",
      NO_CHANGE,
      bridgeBuild(buildInputs, []),
      'POST /bridge/intents: spec no longer takes "partnerFee"',
    ],
    [
      "a build now requires an input that was optional",
      NO_CHANGE,
      bridgeBuild([...buildInputs, "partnerFee"], []),
      'POST /bridge/intents: spec now requires "partnerFee"',
    ],
  ])("breaking: %s", async (_change, be, called, line) => {
    serve(be, called);

    const report = await checkApiDrift();

    expect(report).toMatchObject({ checked: true, hasDrift: true, hasBreaking: true });
    expect(report.details).toMatch(/^Breaking/);
    expect(report.details).toContain(line);
  });

  it.each<[string, unknown, Record<string, unknown>, string]>([
    ["a new endpoint", { paths: { "/new": { get: {} } } }, {}, "GET /new"],
    [
      "a new optional param",
      volumeStats([{ name: "x", in: "query", required: false }]),
      {},
      'GET /solver/volume/stats: spec has param "x"',
    ],
    ["a new response field", volumeStats([], ["filledCount", "x"]), {}, 'spec response has field "x"'],
    [
      "an input a build no longer requires but still takes",
      NO_CHANGE,
      bridgeBuild(
        buildInputs.filter(name => name !== "dstAddress"),
        ["dstAddress", "partnerFee"],
      ),
      'POST /bridge/intents: spec no longer requires "dstAddress"',
    ],
  ])("news: %s", async (_change, be, called, line) => {
    serve(be, called);

    const report = await checkApiDrift();

    expect(report).toMatchObject({ checked: true, hasDrift: true, hasBreaking: false });
    expect(report.details).toMatch(/^News/);
    expect(report.details).toContain(line);
  });

  it("doesn't call a route keyed when its spec also allows no key", async () => {
    serve({ paths: { "/sodax/total_supply": { get: { security: [{}, ...KEYED] } } } });
    expect((await checkApiDrift()).hasDrift).toBe(false);
  });

  it("puts what breaks before the news", async () => {
    serve({ paths: { "/new": { get: {} }, "/partners": {} } });

    const { details } = await checkApiDrift();

    expect(details.indexOf("GET /partners: ")).toBeLessThan(details.indexOf("GET /new"));
  });

  it("keeps quiet about the endpoints left without a tool on purpose", async () => {
    const paths = Object.fromEntries(
      NOT_WRAPPED.map(key => [key.split(" ")[1].replace(/:(\w+)/g, "{$1}"), { get: {} }]),
    );
    serve({ paths });
    expect((await checkApiDrift()).hasDrift).toBe(false);
  });
});

describe("checkApiDrift Discord notifier", () => {
  // A removed route is the simplest way to force breaking drift.
  const DRIFT_SPEC = { paths: { "/partners": {} } };
  const originalWebhook = process.env.DISCORD_WEBHOOK_URL;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    mockFetchJson.mockReset();
    if (originalWebhook === undefined) delete process.env.DISCORD_WEBHOOK_URL;
    else process.env.DISCORD_WEBHOOK_URL = originalWebhook;
  });

  it("does not POST when notify is false, even with a webhook set and drift detected", async () => {
    process.env.DISCORD_WEBHOOK_URL = "https://discord.test/webhook";
    serve(DRIFT_SPEC);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const report = await checkApiDrift({ notify: false });

    expect(report.hasDrift).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not POST when notify is true but DISCORD_WEBHOOK_URL is unset (staging stays silent)", async () => {
    delete process.env.DISCORD_WEBHOOK_URL;
    serve(DRIFT_SPEC);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const report = await checkApiDrift({ notify: true });

    expect(report.hasDrift).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not POST when notify is true and the webhook is set but there is no drift", async () => {
    process.env.DISCORD_WEBHOOK_URL = "https://discord.test/webhook";
    serve({ paths: {} }); // nothing to gap on → no drift
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    vi.stubGlobal("fetch", fetchSpy);

    const report = await checkApiDrift({ notify: true });

    expect(report.hasDrift).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not POST for news alone", async () => {
    process.env.DISCORD_WEBHOOK_URL = "https://discord.test/webhook";
    serve({ paths: { "/some/unknown/endpoint": { get: {} } } });
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    vi.stubGlobal("fetch", fetchSpy);

    const report = await checkApiDrift({ notify: true });

    expect(report.hasDrift).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("POSTs exactly one drift summary with username 'Drift Watcher' when notify + drift + webhook", async () => {
    process.env.DISCORD_WEBHOOK_URL = "https://discord.test/webhook";
    serve(DRIFT_SPEC);
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    vi.stubGlobal("fetch", fetchSpy);

    const report = await checkApiDrift({ notify: true });

    expect(report.hasDrift).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("https://discord.test/webhook");
    expect(init.method).toBe("POST");
    const payload = JSON.parse(init.body as string);
    expect(payload.username).toBe("Drift Watcher");
    expect(payload.content).toContain("issue(s) across");
    expect(payload.content).toContain("Endpoint coverage:");
    expect(payload.content).toContain("Called routes:");
    expect(payload.content.length).toBeLessThanOrEqual(1800);
  });

  it("swallows a network failure on the Discord POST without throwing", async () => {
    process.env.DISCORD_WEBHOOK_URL = "https://discord.test/webhook";
    serve(DRIFT_SPEC);
    const fetchSpy = vi.fn().mockRejectedValue(new Error("network down"));
    vi.stubGlobal("fetch", fetchSpy);

    const report = await checkApiDrift({ notify: true });

    // Resolves normally despite the POST failing; the report still reflects drift.
    expect(report.hasDrift).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
