import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Partial: loading the tools loads the API client, which registers its route templates.
vi.mock("./http.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./http.js")>()),
  fetchJson: vi.fn(),
}));

import { SODAX_API_BASE_URL, SODAX_BRIDGE_BASE_URL, SODAX_LEVERAGE_BASE_URL } from "../constants.js";
import { checkApiDrift } from "./apiDriftCheck.js";
import { diff, requiredFields, resolveResponseFields } from "./apiDriftCheckUtils.js";
import { CALLED_ROUTES } from "./apiDriftContract.js";
import { HttpError, fetchJson } from "./http.js";
import { logger } from "./logger.js";

const mockFetchJson = vi.mocked(fetchJson);

/** A spec listing `routes` with the inputs CALLED_ROUTES records: GET ones as required query params, others a body. */
function specOf(routes: Record<string, string[]>) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [key, required] of Object.entries(routes)) {
    const [method, path] = key.split(" ");
    paths[path] = {
      ...paths[path],
      [method.toLowerCase()]:
        method === "GET"
          ? { parameters: required.map(name => ({ name, in: "query", required: true })) }
          : { requestBody: { content: { "application/json": { schema: { type: "object", required } } } } },
    };
  }
  return { paths };
}

/** Serves `be` for the data API and a matching spec per called API unless `called[base]` replaces it; "fail" or an Error throws. */
function serve(be: unknown, called: Record<string, unknown> = {}) {
  const specs: Record<string, unknown> = { [SODAX_API_BASE_URL]: be };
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
      const Dto = { type: "object", required: [...LEVERAGE["POST /leverage-yield/intents/deposit"], "x"] };
      serve(CLEAN_BE, { [SODAX_LEVERAGE_BASE_URL]: { ...leverage, components: { schemas: { Dto } } } });

      const report = await checkApiDrift();

      expect(report.hasDrift).toBe(true);
      expect(report.summary.requiredGaps).toBe(1);
      expect(report.details).toContain('POST /leverage-yield/intents/deposit: spec now requires "x"');
    });

    it("flags an input a called route no longer requires", async () => {
      serve(CLEAN_BE, { [SODAX_LEVERAGE_BASE_URL]: specOf({ ...LEVERAGE, "GET /leverage-yield/total-assets": [] }) });

      const report = await checkApiDrift();

      expect(report.hasDrift).toBe(true);
      expect(report.summary.requiredGaps).toBe(1);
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
      expect(report.summary.totalEndpoints).toBe(1 + Object.keys(LEVERAGE).length);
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

    it("CALLED_ROUTES names every route the bridge and leverage clients call", () => {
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
      expect(calledIn("./leverage/leverageApi.ts", "./shared/intent/api.ts")).toEqual(
        recorded(SODAX_LEVERAGE_BASE_URL, "/leverage-yield"),
      );
    });
  });
});

describe("checkApiDrift Discord notifier", () => {
  // An unknown endpoint is the simplest way to force hasDrift: true.
  const DRIFT_SPEC = { paths: { "/some/unknown/endpoint": { get: {} } } };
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
