import { describe, expect, it } from "vitest";
import type { KeyRefusal } from "./apiKeyVerification.js";
import {
  ConnectionError,
  apiKeyStatus,
  describeProfiles,
  profileFromArgs,
  profileFromRequest,
  selectToolsets,
} from "./profiles.js";

const on = { switches: { swap: true, bridge: false, leverage: false, moneyMarket: false } };
const off = { switches: { swap: false, bridge: false, leverage: false, moneyMarket: false } };
const keyed = { apiKey: "valid" } as const;
const keyless = { apiKey: "missing" } as const;
const malformed = { apiKey: "malformed" } as const;
const GET_A_KEY =
  "An organisation's Owner or Admin creates one in the partner portal, https://portal.sodax.com (API keys, then Create key). How to use it: https://docs.sodax.com/developers/how-to/api-keys";
const NOT_A_SODAX_KEY = "isn't a SODAX API key (a sodax_… key alone, at most 128 characters)";

function refusal(requested: unknown, opts: Parameters<typeof selectToolsets>[1]): ConnectionError {
  try {
    selectToolsets(requested, opts);
  } catch (error) {
    if (error instanceof ConnectionError) return error;
    throw error;
  }
  throw new Error("expected a ConnectionError");
}

describe("selectToolsets", () => {
  it.each([undefined, "all", " ALL "])("serves both to a keyed default connection (%j)", profile => {
    expect(selectToolsets(profile, { ...keyed, ...on })).toEqual({
      builder: true,
      swap: true,
      bridge: false,
      leverage: false,
      moneyMarket: false,
    });
  });

  it("gives a keyless default connection the builder tools only, and says the swap tools need a key", () => {
    const selection = selectToolsets(undefined, { ...keyless, ...on });
    expect(selection).toEqual({
      builder: true,
      swap: false,
      bridge: false,
      leverage: false,
      moneyMarket: false,
      keyHint: expect.any(String),
    });
    expect(selection.keyHint).toContain("x-api-key header");
    expect(selection.keyHint).toContain(GET_A_KEY);
  });

  it("tells a default connection with a malformed key that the value isn't a SODAX key", () => {
    const selection = selectToolsets("all", { ...malformed, ...on });
    expect([selection.builder, selection.swap]).toEqual([true, false]);
    expect(selection.keyHint).toBe(
      `This connection has no swap tools: they need a SODAX API key. The x-api-key value (SODAX_API_KEY on stdio) ${NOT_A_SODAX_KEY}, so calls go out without one. ${GET_A_KEY}`,
    );
  });

  it.each([
    ["builder", on],
    ["builder", off],
    ["all", off],
  ] as const)("tells a %s connection (switch %j) its malformed key is dropped", (profile, switchOpts) => {
    const selection = selectToolsets(profile, { ...malformed, ...switchOpts });
    expect([selection.builder, selection.swap]).toEqual([true, false]);
    expect(selection.keyHint).toBe(
      `The x-api-key value (SODAX_API_KEY on stdio) ${NOT_A_SODAX_KEY}, so calls go out without one. ${GET_A_KEY}`,
    );
  });

  it("adds no key hint where a key wouldn't bring the swap tools", () => {
    expect(selectToolsets("all", { ...keyed, ...on }).keyHint).toBeUndefined();
    expect(selectToolsets("builder", { ...keyless, ...on }).keyHint).toBeUndefined();
    expect(selectToolsets("all", { ...keyless, ...off }).keyHint).toBeUndefined();
  });

  it("keeps the swap tools out of every profile while the switch is off", () => {
    expect(selectToolsets("all", { ...keyed, ...off })).toEqual({
      builder: true,
      swap: false,
      bridge: false,
      leverage: false,
      moneyMarket: false,
    });
    expect(selectToolsets("builder", { ...keyed, ...off })).toEqual({
      builder: true,
      swap: false,
      bridge: false,
      leverage: false,
      moneyMarket: false,
    });
  });

  it("never gives a builder connection the swap tools", () => {
    expect(selectToolsets("builder", { ...keyed, ...on })).toEqual({
      builder: true,
      swap: false,
      bridge: false,
      leverage: false,
      moneyMarket: false,
    });
  });

  it("serves only the swap tools to a keyed swap connection", () => {
    expect(selectToolsets(" Swap ", { ...keyed, ...on })).toEqual({
      builder: false,
      swap: true,
      bridge: false,
      leverage: false,
      moneyMarket: false,
    });
  });

  it.each(["bogus", ["swap", "all"], { swap: "1" }])("refuses an unknown profile (%j) without echoing it", profile => {
    const error = refusal(profile, { ...keyed, ...on });
    expect([error.httpStatus, error.rpcCode]).toEqual([400, -32602]);
    expect(error.message).toBe("Unknown profile. Use builder, swap, all.");
  });

  it("lists only the enabled profiles while the switch is off", () => {
    expect(refusal("bogus", { ...keyed, ...off }).message).toBe("Unknown profile. Use builder, all.");
  });

  it("refuses swap while the switch is off, before asking for a key", () => {
    const error = refusal("swap", { ...keyless, ...off });
    expect([error.httpStatus, error.rpcCode]).toEqual([400, -32602]);
    expect(error.message).toContain("turned off");
  });

  it("refuses a keyless swap connection with 403 and where to get a key", () => {
    const error = refusal("swap", { ...keyless, ...on });
    expect([error.httpStatus, error.rpcCode]).toEqual([403, -32000]);
    expect(error.message).toMatch(/^API key required for the swap profile\. Send it in the x-api-key header/);
    expect(error.message).toContain(GET_A_KEY);
  });

  it("refuses a swap connection whose key isn't a SODAX key, saying so", () => {
    const error = refusal("swap", { ...malformed, ...on });
    expect([error.httpStatus, error.rpcCode]).toEqual([403, -32000]);
    expect(error.message).toBe(
      `A SODAX API key is required for the swap profile. The x-api-key value (SODAX_API_KEY on stdio) ${NOT_A_SODAX_KEY}. ${GET_A_KEY}`,
    );
  });
});

describe("selectToolsets with a key enforce refuses", () => {
  const FAILED = ["unknown_key", "suspended", "insufficient_scope", "snapshot_unavailable"] as const;
  const refused = (outcome: KeyRefusal) => ({ ...keyed, ...on, keyRefused: { swap: outcome } });

  it.each([
    ["unknown_key", 403, "API_KEY_UNKNOWN", /isn't an active SODAX API key: it may be mistyped or revoked/],
    ["suspended", 403, "ORG_SUSPENDED", /organisation this API key belongs to is suspended/],
    ["insufficient_scope", 403, "API_KEY_SCOPE", /lacks the swaps:read and swaps:write scopes/],
    ["snapshot_unavailable", 503, "KEY_CHECK_UNAVAILABLE", /temporarily unavailable\. Reconnect in a minute/],
  ] as const)("refuses a swap connection whose key is %s", (outcome, status, code, message) => {
    const error = refusal("swap", refused(outcome));
    expect([error.httpStatus, error.rpcCode, error.code]).toEqual([status, -32000, code]);
    expect(error.message).toMatch(message);
  });

  it.each(FAILED)("gives a default connection whose key is %s the builder tools only, and says why", outcome => {
    const selection = selectToolsets(undefined, refused(outcome));
    expect([selection.builder, selection.swap]).toEqual([true, false]);
    expect(selection.keyHint).toBe(`This connection has no swap tools. ${refusal("swap", refused(outcome)).message}`);
  });

  it("leaves a builder connection alone", () => {
    expect(selectToolsets("builder", refused("unknown_key"))).toEqual({
      builder: true,
      swap: false,
      bridge: false,
      leverage: false,
      moneyMarket: false,
    });
  });

  it("refuses a bridge connection whose key lacks the bridge scopes, naming them", () => {
    const opts = {
      ...keyed,
      switches: { swap: true, bridge: true, leverage: false, moneyMarket: false },
      keyRefused: { bridge: "insufficient_scope" as const },
    };
    const error = refusal("bridge", opts);
    expect([error.httpStatus, error.code]).toEqual([403, "API_KEY_SCOPE"]);
    expect(error.message).toMatch(/lacks the bridge:read and bridge:write scopes the bridge tools need/);
    expect(selectToolsets("swap", opts)).toEqual({
      builder: false,
      swap: true,
      bridge: false,
      leverage: false,
      moneyMarket: false,
    });
  });

  it("says once why a key refused alike for both toolsets has neither", () => {
    const both = { ...keyed, switches: { swap: true, bridge: true, leverage: false, moneyMarket: false } };
    const hint = selectToolsets(undefined, {
      ...both,
      keyRefused: { swap: "unknown_key", bridge: "unknown_key" },
    }).keyHint;
    expect(hint).toBe(
      `This connection has no swap or bridge tools. ${refusal("swap", refused("unknown_key")).message}`,
    );
  });

  it("lets an existing refusal win over the keyset's", () => {
    expect(refusal("swap", { ...refused("unknown_key"), ...off }).code).toBe("SWAP_PROFILE_OFF");
    expect(refusal("bogus", refused("unknown_key")).code).toBe("UNKNOWN_PROFILE");
    expect(selectToolsets("all", { ...refused("unknown_key"), ...off })).toEqual({
      builder: true,
      swap: false,
      bridge: false,
      leverage: false,
      moneyMarket: false,
    });
  });
});

describe("apiKeyStatus", () => {
  it.each([
    [" sodax_test-key_1 ", "valid"],
    [`sodax_${"a".repeat(122)}`, "valid"],
    ["Bearer sodax_a", "malformed"],
    ["sodax_a, sodax_b", "malformed"],
    ["sodax_", "malformed"],
    ["sk-live-abc123", "malformed"],
    [`sodax_${"a".repeat(123)}`, "malformed"],
    [undefined, "missing"],
    ["", "missing"],
    ["  ", "missing"],
  ])("%j → %s", (value, expected) => {
    expect(apiKeyStatus(value)).toBe(expected);
  });
});

describe("describeProfiles", () => {
  it("describes swap as off while the switch is off", () => {
    expect(describeProfiles({ swap: false, bridge: false, leverage: false, moneyMarket: false }).swap).toBe(
      "Turned off on this server",
    );
    expect(describeProfiles({ swap: true, bridge: false, leverage: false, moneyMarket: false }).swap).toContain(
      "x-api-key",
    );
  });

  it("offers the swap tools in all only while the switch is on", () => {
    expect(describeProfiles({ swap: false, bridge: false, leverage: false, moneyMarket: false }).all).toBe(
      "The builder tools; the swap tools are turned off on this server",
    );
    expect(describeProfiles({ swap: true, bridge: false, leverage: false, moneyMarket: false }).all).toContain(
      "x-api-key",
    );
  });
});

describe("profileFromRequest", () => {
  const req = (query: { profile?: unknown }, header?: string) => ({ query, get: () => header });

  it("prefers the query over the header", () => {
    expect(profileFromRequest(req({ profile: "swap" }, "builder"))).toBe("swap");
    expect(profileFromRequest(req({}, "builder"))).toBe("builder");
    expect(profileFromRequest(req({}))).toBeUndefined();
  });

  it("treats a blank query as unset, so it can't override the header", () => {
    expect(profileFromRequest(req({ profile: "" }, "builder"))).toBe("builder");
    expect(profileFromRequest(req({ profile: " " }, "builder"))).toBe("builder");
  });
});

describe("profileFromArgs", () => {
  it("prefers --profile over MCP_PROFILE and ignores other arguments", () => {
    expect(profileFromArgs(["--profile", "swap"], {})).toBe("swap");
    expect(profileFromArgs(["--profile=builder", "--verbose", "x"], { MCP_PROFILE: "swap" })).toBe("builder");
    expect(profileFromArgs(["--verbose"], { MCP_PROFILE: "swap" })).toBe("swap");
    expect(profileFromArgs([], {})).toBeUndefined();
  });

  it("treats a blank --profile as unset", () => {
    expect(profileFromArgs(["--profile="], { MCP_PROFILE: "builder" })).toBe("builder");
  });
});

describe("the bridge profile", () => {
  const both = { switches: { swap: true, bridge: true, leverage: false, moneyMarket: false } };

  it("is off unless its switch is on, whatever the swap switch says", () => {
    const error = refusal("bridge", { ...keyed, ...on });
    expect(error).toMatchObject({ httpStatus: 400, code: "BRIDGE_PROFILE_OFF" });
    expect(selectToolsets("all", { ...keyed, ...on })).toEqual({
      builder: true,
      swap: true,
      bridge: false,
      leverage: false,
      moneyMarket: false,
    });
    expect(refusal("nope", { ...keyed, ...on }).message).toBe("Unknown profile. Use builder, swap, all.");
  });

  it("serves only the bridge tools to a keyed bridge connection, and every toolset to a keyed default one", () => {
    expect(selectToolsets("bridge", { ...keyed, ...both })).toEqual({
      builder: false,
      swap: false,
      bridge: true,
      leverage: false,
      moneyMarket: false,
    });
    expect(selectToolsets(undefined, { ...keyed, ...both })).toEqual({
      builder: true,
      swap: true,
      bridge: true,
      leverage: false,
      moneyMarket: false,
    });
    expect(selectToolsets("swap", { ...keyed, ...both })).toEqual({
      builder: false,
      swap: true,
      bridge: false,
      leverage: false,
      moneyMarket: false,
    });
    expect(refusal("nope", { ...keyed, ...both }).message).toBe("Unknown profile. Use builder, swap, bridge, all.");
  });

  it("needs a SODAX key, and says the default connection's keyed tools need one", () => {
    expect(refusal("bridge", { ...keyless, ...both })).toMatchObject({ httpStatus: 403, code: "API_KEY_REQUIRED" });
    expect(refusal("bridge", { ...malformed, ...both })).toMatchObject({ code: "API_KEY_MALFORMED" });
    const selection = selectToolsets(undefined, { ...keyless, ...both });
    expect(selection).toMatchObject({ builder: true, swap: false, bridge: false, leverage: false, moneyMarket: false });
    expect(selection.keyHint).toMatch(/^This connection has no swap or bridge tools: they need a SODAX API key\./);
  });

  it("is described as off or on", () => {
    expect(describeProfiles({ swap: true, bridge: false, leverage: false, moneyMarket: false }).bridge).toBe(
      "Turned off on this server",
    );
    expect(describeProfiles({ swap: true, bridge: true, leverage: false, moneyMarket: false })).toMatchObject({
      bridge: "Bridge tools; needs an x-api-key header",
      all: "The builder, swap and bridge tools; the swap and bridge tools only with an x-api-key header",
    });
    expect(describeProfiles({ swap: false, bridge: true, leverage: false, moneyMarket: false }).all).toBe(
      "The builder and bridge tools; the bridge tools only with an x-api-key header",
    );
  });
});

describe("the money market profile", () => {
  const mm = { switches: { swap: true, bridge: false, leverage: false, moneyMarket: true } };

  it("is off unless its switch is on", () => {
    expect(refusal("moneyMarket", { ...keyed, ...on })).toMatchObject({
      httpStatus: 400,
      code: "MONEY_MARKET_PROFILE_OFF",
    });
  });

  it("is named with its capital or without", () => {
    for (const name of ["moneyMarket", "moneymarket", " MONEYMARKET "]) {
      expect(selectToolsets(name, { ...keyed, ...mm })).toEqual({
        builder: false,
        swap: false,
        bridge: false,
        leverage: false,
        moneyMarket: true,
      });
    }
    expect(refusal("nope", { ...keyed, ...mm }).message).toBe("Unknown profile. Use builder, swap, moneyMarket, all.");
  });

  it("is spelled out in sentences", () => {
    expect(describeProfiles(mm.switches)).toMatchObject({
      moneyMarket: "Money market tools; needs an x-api-key header",
      all: "The builder, swap and money market tools; the swap and money market tools only with an x-api-key header",
    });
    expect(selectToolsets(undefined, { ...keyless, ...mm }).keyHint).toMatch(
      /^This connection has no swap or money market tools: they need a SODAX API key\./,
    );
  });
});
