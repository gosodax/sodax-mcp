/**
 * Tool profiles: which toolsets a connection gets (see `describeProfiles`).
 *
 * Pure: callers read the request, argv and env and pass the values in.
 */

import { parseArgs } from "node:util";
import { GET_A_KEY } from "../constants.js";
import { BRIDGE_SCOPES, type KeyRefusal, SWAP_SCOPES } from "./apiKeyVerification.js";
import { MAX_API_KEY_LENGTH, parseApiKey } from "./requestContext.js";

const PROFILES = ["builder", "swap", "bridge", "all"] as const;
type Profile = (typeof PROFILES)[number];

export interface Toolsets {
  builder: boolean;
  swap: boolean;
  bridge: boolean;
}

/** The toolsets a connection gets, plus a line for the agent when its key was dropped or would add keyed tools. */
export interface ToolSelection extends Toolsets {
  keyHint?: string;
}

/** What each profile serves. The two flags are the server's kill switches for the swap and the bridge tools. */
export function describeProfiles(swapToolsEnabled: boolean, bridgeToolsEnabled = false): Record<Profile, string> {
  const keyed = [swapToolsEnabled && "swap", bridgeToolsEnabled && "bridge"].filter(Boolean).join(" and ");
  const served = swapToolsEnabled ? "builder, swap and bridge" : "builder and bridge";
  return {
    builder: "Data, relay and SDK docs tools",
    swap: swapToolsEnabled ? "Swap tools; needs an x-api-key header" : "Turned off on this server",
    bridge: bridgeToolsEnabled ? "Bridge tools; needs an x-api-key header" : "Turned off on this server",
    all: !bridgeToolsEnabled
      ? swapToolsEnabled
        ? "Both; the swap tools only with an x-api-key header"
        : "The builder tools; the swap tools are turned off on this server"
      : `The ${served} tools; the ${keyed} tools only with an x-api-key header`,
  };
}

/** The caller's key as the swap gate sees it: a SODAX key, a value that isn't one, or none (blank counts as none). */
export type ApiKeyStatus = "valid" | "malformed" | "missing";

export function apiKeyStatus(raw: string | undefined): ApiKeyStatus {
  if (parseApiKey(raw)) return "valid";
  return raw?.trim() ? "malformed" : "missing";
}

/**
 * A connection setting the server refuses. Sent as a JSON-RPC error before any server is built:
 * 400 is invalid params (-32602); 403 and 503 the generic server error (-32000) the MCP SDK uses for its own
 * 403s. Never 401: an MCP client with OAuth support answers a 401 by starting its OAuth flow, so the agent would
 * never see the message. `code` names the refusal on the request's log record.
 */
export class ConnectionError extends Error {
  readonly rpcCode: -32602 | -32000;

  constructor(
    readonly httpStatus: 400 | 403 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ConnectionError";
    this.rpcCode = httpStatus === 400 ? -32602 : -32000;
  }
}

/** `SODAX_SWAP_TOOLS_ENABLED`, a kill switch: unset, empty or `true` serves the swap tools; `false` turns them off. */
export function parseSwapToolsEnabled(value: string | undefined): boolean {
  return parseFlag("SODAX_SWAP_TOOLS_ENABLED", value, true);
}

/** `SODAX_BRIDGE_TOOLS_ENABLED`, a kill switch off by default: only `true` serves the bridge tools. */
export function parseBridgeToolsEnabled(value: string | undefined): boolean {
  return parseFlag("SODAX_BRIDGE_TOOLS_ENABLED", value, false);
}

function parseFlag(name: string, value: string | undefined, unset: boolean): boolean {
  const flag = value?.trim().toLowerCase() || String(unset);
  if (flag === "true" || flag === "false") return flag === "true";
  throw new Error(`${name} must be "true" or "false"`);
}

// What's wrong with the caller's key and how to fix it. The value is never echoed.
const SEND_A_KEY = `Send it in the x-api-key header (SODAX_API_KEY on stdio). ${GET_A_KEY}`;
const NOT_A_SODAX_KEY = `The x-api-key value (SODAX_API_KEY on stdio) isn't a SODAX API key (a sodax_… key alone, at most ${MAX_API_KEY_LENGTH} characters)`;
const KEY_DROPPED = `${NOT_A_SODAX_KEY}, so calls go out without one. ${GET_A_KEY}`;

/** The toolsets that need a SODAX API key, each checked against its own scopes. */
export const KEYED_TOOLSETS = ["swap", "bridge"] as const;
export type KeyedToolset = (typeof KEYED_TOOLSETS)[number];
export type KeyRefusals = Partial<Record<KeyedToolset, KeyRefusal>>;
export const TOOLSET_SCOPES: Record<KeyedToolset, readonly string[]> = { swap: SWAP_SCOPES, bridge: BRIDGE_SCOPES };

// Why the keyset refused a key, for its refusal and for the `all` profile's hint. The key is never echoed.
const KEY_REFUSALS: Record<
  KeyRefusal,
  { httpStatus: 403 | 503; code: string; message: (toolset: KeyedToolset) => string }
> = {
  unknown_key: {
    httpStatus: 403,
    code: "API_KEY_UNKNOWN",
    message: () => `The x-api-key isn't an active SODAX API key: it may be mistyped or revoked. ${GET_A_KEY}`,
  },
  suspended: {
    httpStatus: 403,
    code: "ORG_SUSPENDED",
    message: () => "The organisation this API key belongs to is suspended. Ask SODAX to reinstate it.",
  },
  insufficient_scope: {
    httpStatus: 403,
    code: "API_KEY_SCOPE",
    message: toolset =>
      `This API key lacks the ${TOOLSET_SCOPES[toolset].join(" and ")} scopes the ${toolset} tools need. ${GET_A_KEY}`,
  },
  snapshot_unavailable: {
    httpStatus: 503,
    code: "KEY_CHECK_UNAVAILABLE",
    message: () =>
      "API key verification is temporarily unavailable. Reconnect in a minute; the key itself may be fine.",
  },
};

const refusalMessage = (outcome: KeyRefusal, toolset: KeyedToolset) => KEY_REFUSALS[outcome].message(toolset);

/** The refusal for a key the keyset failed, as the toolset's own profile gets it. */
export function keyRefusalError(outcome: KeyRefusal, toolset: KeyedToolset = "swap"): ConnectionError {
  const { httpStatus, code } = KEY_REFUSALS[outcome];
  return new ConnectionError(httpStatus, code, refusalMessage(outcome, toolset));
}

interface SelectOptions {
  apiKey: ApiKeyStatus;
  swapToolsEnabled: boolean;
  bridgeToolsEnabled?: boolean;
  /** Why `enforce` refuses this valid key, per toolset (`checkKey` in connection.ts); none when it passes or keys aren't enforced. */
  keyRefused?: KeyRefusals;
}

/** The profiles that need a key, and whether this server serves them. */
type Switches = Pick<SelectOptions, "swapToolsEnabled" | "bridgeToolsEnabled">;

const keyedOn = (profile: KeyedToolset, opts: Switches) =>
  profile === "swap" ? opts.swapToolsEnabled : opts.bridgeToolsEnabled === true;

/**
 * The keyed toolset whose key verdict a connection's record carries: its profile's own, or for `all` the first one
 * this server serves (in `KEYED_TOOLSETS` order).
 */
export function recordedToolset(requested: unknown, opts: Switches): KeyedToolset {
  const profile = parseProfile(requested);
  const own = KEYED_TOOLSETS.find(toolset => toolset === profile);
  const served = KEYED_TOOLSETS.find(toolset => keyedOn(toolset, opts));
  return own ?? served ?? KEYED_TOOLSETS[0];
}

/** The profile a connection asked for, "all" when it named none; undefined for one that isn't a profile. */
export function parseProfile(requested: unknown): Profile | undefined {
  if (requested === undefined) return "all";
  if (typeof requested !== "string") return undefined; // e.g. a repeated ?profile=
  const profile = requested.trim().toLowerCase();
  return PROFILES.find(known => known === profile);
}

export function selectToolsets(requested: unknown, opts: SelectOptions): ToolSelection {
  const profile = parseProfile(requested);
  if (!profile) {
    const enabled = PROFILES.filter(known => (known !== "swap" && known !== "bridge") || keyedOn(known, opts));
    // The requested value isn't echoed back: it's caller input of any size.
    throw new ConnectionError(400, "UNKNOWN_PROFILE", `Unknown profile. Use ${enabled.join(", ")}.`);
  }
  if ((profile === "swap" || profile === "bridge") && !keyedOn(profile, opts)) {
    throw new ConnectionError(
      400,
      `${profile.toUpperCase()}_PROFILE_OFF`,
      `The ${profile} profile is turned off on this server. Use builder or all.`,
    );
  }
  if ((profile === "swap" || profile === "bridge") && opts.apiKey === "missing") {
    throw new ConnectionError(403, "API_KEY_REQUIRED", `API key required for the ${profile} profile. ${SEND_A_KEY}`);
  }
  if ((profile === "swap" || profile === "bridge") && opts.apiKey === "malformed") {
    throw new ConnectionError(
      403,
      "API_KEY_MALFORMED",
      `A SODAX API key is required for the ${profile} profile. ${NOT_A_SODAX_KEY}. ${GET_A_KEY}`,
    );
  }
  // After the refusals above: a profile or shape problem is the one to fix first.
  const refused = profile === "swap" || profile === "bridge" ? opts.keyRefused?.[profile] : undefined;
  if (refused) throw keyRefusalError(refused, profile as KeyedToolset);
  const keyed = (toolset: KeyedToolset) =>
    (profile === toolset || profile === "all") &&
    keyedOn(toolset, opts) &&
    opts.apiKey === "valid" &&
    !opts.keyRefused?.[toolset];
  const toolsets = {
    builder: profile === "builder" || profile === "all",
    swap: keyed("swap"),
    bridge: keyed("bridge"),
  };
  const keyHint = keyHintFor(profile, opts);
  return keyHint ? { ...toolsets, keyHint } : toolsets;
}

/**
 * The agent can't see these otherwise: a keyless `all` has keyed tools to unlock, a malformed key is dropped, the
 * keyset refused the key for a toolset.
 */
function keyHintFor(profile: Profile, opts: SelectOptions): string | undefined {
  const locked = KEYED_TOOLSETS.filter(toolset => keyedOn(toolset, opts));
  if (profile === "all" && locked.length > 0) {
    if (opts.apiKey !== "valid") {
      const keyFix = opts.apiKey === "malformed" ? KEY_DROPPED : SEND_A_KEY;
      return `This connection has no ${locked.join(" or ")} tools: they need a SODAX API key. ${keyFix}`;
    }
    // One sentence per reason: a revoked key locks both toolsets alike, a missing scope each its own way.
    const refused = new Map<string, KeyedToolset[]>();
    for (const toolset of locked) {
      const outcome = opts.keyRefused?.[toolset];
      if (outcome) {
        const message = refusalMessage(outcome, toolset);
        refused.set(message, [...(refused.get(message) ?? []), toolset]);
      }
    }
    if (refused.size > 0) {
      return [...refused]
        .map(([why, toolsets]) => `This connection has no ${toolsets.join(" or ")} tools. ${why}`)
        .join(" ");
    }
  }
  return opts.apiKey === "malformed" ? KEY_DROPPED : undefined;
}

/** A connection parameter is set unless it is absent or a blank string. */
export function isSet(value: unknown): boolean {
  return typeof value === "string" ? value.trim() !== "" : value !== undefined;
}

/** The first value that is set, so a blank `?profile=` can't override the header. */
function firstSet(...values: unknown[]): unknown {
  return values.find(isSet);
}

/** HTTP: `?profile=` wins over the `x-sodax-profile` header, since URL-only clients can only set the query. */
export function profileFromRequest(req: {
  query: { profile?: unknown };
  get(header: string): string | undefined;
}): unknown {
  return firstSet(req.query.profile, req.get("x-sodax-profile"));
}

/** stdio: `--profile` wins over `MCP_PROFILE`. Other arguments are ignored, never fatal. */
export function profileFromArgs(argv: string[], env: NodeJS.ProcessEnv): unknown {
  const { values } = parseArgs({
    args: argv,
    options: { profile: { type: "string" } },
    strict: false,
    allowPositionals: true,
  });
  return firstSet(values.profile, env.MCP_PROFILE);
}
