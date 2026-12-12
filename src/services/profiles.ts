/**
 * Tool profiles: which toolsets a connection gets (see `describeProfiles`).
 *
 * Pure: callers read the request, argv and env and pass the values in.
 */

import { parseArgs } from "node:util";
import { GET_A_KEY } from "../constants.js";
import type { KeyRefusal } from "./apiKeyVerification.js";
import { MAX_API_KEY_LENGTH, parseApiKey } from "./requestContext.js";
import {
  KEYED_TOOLSETS,
  type KeyedToolset,
  type Switches,
  TOOLSET_NAMES,
  TOOLSET_SCOPES,
  type ToolsetName,
  type Toolsets,
  isKeyed,
  perKeyedToolset,
  perToolset,
  toolsetLabel,
} from "./toolsets.js";

export { KEYED_TOOLSETS, type KeyedToolset, type Switches, TOOLSET_SCOPES, type Toolsets };

type Profile = ToolsetName | "all";
const PROFILES: readonly Profile[] = [...TOOLSET_NAMES, "all"];

/** The toolsets a connection gets, plus a line for the agent when its key was dropped or would add keyed tools. */
export interface ToolSelection extends Toolsets {
  keyHint?: string;
}

const capitalized = (word: string) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
/** "a", "a and b", "a, b and c". */
const listed = (words: readonly string[]) =>
  [words.slice(0, -1).join(", "), words.at(-1)].filter(Boolean).join(" and ");

/** What each profile serves on a server with these kill switches. */
export function describeProfiles(switches: Switches): Record<Profile, string> {
  const served = KEYED_TOOLSETS.filter(toolset => switches[toolset]);
  return {
    builder: "Data, relay and SDK docs tools",
    ...perKeyedToolset(toolset =>
      switches[toolset]
        ? `${capitalized(toolsetLabel(toolset))} tools; needs an x-api-key header`
        : "Turned off on this server",
    ),
    all: describeAll(served),
  };
}

// The first two sentences predate the bridge tools and are kept as clients know them.
function describeAll(served: readonly KeyedToolset[]): string {
  if (served.length === 0) return "The builder tools; the swap tools are turned off on this server";
  if (served.length === 1 && served[0] === "swap") return "Both; the swap tools only with an x-api-key header";
  const names = served.map(toolsetLabel);
  return `The ${listed(["builder", ...names])} tools; the ${listed(names)} tools only with an x-api-key header`;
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

// What's wrong with the caller's key and how to fix it. The value is never echoed.
const SEND_A_KEY = `Send it in the x-api-key header (SODAX_API_KEY on stdio). ${GET_A_KEY}`;
const NOT_A_SODAX_KEY = `The x-api-key value (SODAX_API_KEY on stdio) isn't a SODAX API key (a sodax_… key alone, at most ${MAX_API_KEY_LENGTH} characters)`;
const KEY_DROPPED = `${NOT_A_SODAX_KEY}, so calls go out without one. ${GET_A_KEY}`;

export type KeyRefusals = Partial<Record<KeyedToolset, KeyRefusal>>;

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
      `This API key lacks the ${TOOLSET_SCOPES[toolset].join(" and ")} scopes the ${toolsetLabel(toolset)} tools need. ${GET_A_KEY}`,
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
  switches: Switches;
  /** Why `enforce` refuses this valid key, per toolset (`checkKey` in connection.ts); none when it passes or keys aren't enforced. */
  keyRefused?: KeyRefusals;
}

/**
 * The keyed toolset whose key verdict a connection's record carries: its profile's own, or for `all` the first one
 * this server serves (in `KEYED_TOOLSETS` order).
 */
export function recordedToolset(requested: unknown, switches: Switches): KeyedToolset {
  const profile = parseProfile(requested);
  const own = KEYED_TOOLSETS.find(toolset => toolset === profile);
  const served = KEYED_TOOLSETS.find(toolset => switches[toolset]);
  return own ?? served ?? KEYED_TOOLSETS[0];
}

/** The profile a connection asked for, "all" when it named none; undefined for one that isn't a profile. */
export function parseProfile(requested: unknown): Profile | undefined {
  if (requested === undefined) return "all";
  if (typeof requested !== "string") return undefined; // e.g. a repeated ?profile=
  // A profile is matched whatever its case: `moneyMarket` has a capital of its own.
  const profile = requested.trim().toLowerCase();
  return PROFILES.find(known => known.toLowerCase() === profile);
}

export function selectToolsets(requested: unknown, opts: SelectOptions): ToolSelection {
  const profile = parseProfile(requested);
  if (!profile) {
    const enabled = PROFILES.filter(known => known === "all" || !isKeyed(known) || opts.switches[known]);
    // The requested value isn't echoed back: it's caller input of any size.
    throw new ConnectionError(400, "UNKNOWN_PROFILE", `Unknown profile. Use ${enabled.join(", ")}.`);
  }
  const keyedProfile = KEYED_TOOLSETS.find(toolset => toolset === profile);
  if (keyedProfile && !opts.switches[keyedProfile]) {
    throw new ConnectionError(
      400,
      `${toolsetLabel(keyedProfile).replaceAll(" ", "_").toUpperCase()}_PROFILE_OFF`,
      `The ${keyedProfile} profile is turned off on this server. Use builder or all.`,
    );
  }
  if (keyedProfile && opts.apiKey === "missing") {
    throw new ConnectionError(
      403,
      "API_KEY_REQUIRED",
      `API key required for the ${keyedProfile} profile. ${SEND_A_KEY}`,
    );
  }
  if (keyedProfile && opts.apiKey === "malformed") {
    throw new ConnectionError(
      403,
      "API_KEY_MALFORMED",
      `A SODAX API key is required for the ${keyedProfile} profile. ${NOT_A_SODAX_KEY}. ${GET_A_KEY}`,
    );
  }
  // After the refusals above: a profile or shape problem is the one to fix first.
  const refused = keyedProfile && opts.keyRefused?.[keyedProfile];
  if (keyedProfile && refused) throw keyRefusalError(refused, keyedProfile);
  const unlocked = (toolset: KeyedToolset) =>
    opts.switches[toolset] && opts.apiKey === "valid" && !opts.keyRefused?.[toolset];
  const toolsets = perToolset(
    toolset => (profile === toolset || profile === "all") && (!isKeyed(toolset) || unlocked(toolset)),
  );
  const keyHint = keyHintFor(profile, opts);
  return keyHint ? { ...toolsets, keyHint } : toolsets;
}

/**
 * The agent can't see these otherwise: a keyless `all` has keyed tools to unlock, a malformed key is dropped, the
 * keyset refused the key for a toolset.
 */
function keyHintFor(profile: Profile, opts: SelectOptions): string | undefined {
  const locked = KEYED_TOOLSETS.filter(toolset => opts.switches[toolset]);
  if (profile === "all" && locked.length > 0) {
    if (opts.apiKey !== "valid") {
      const keyFix = opts.apiKey === "malformed" ? KEY_DROPPED : SEND_A_KEY;
      return `This connection has no ${locked.map(toolsetLabel).join(" or ")} tools: they need a SODAX API key. ${keyFix}`;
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
        .map(([why, toolsets]) => `This connection has no ${toolsets.map(toolsetLabel).join(" or ")} tools. ${why}`)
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
