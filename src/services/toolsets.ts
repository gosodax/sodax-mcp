/**
 * The toolsets this server can serve, in the order they are listed, registered and described. Adding one here is the
 * start of adding a toolset: the compiler then asks for its entries in server.ts, `COMPOSITION` (its tools and
 * instructions) and, for a keyed one, `STORES` (its record store).
 *
 * Pure data and helpers: nothing here imports a tool.
 */

import { BRIDGE_SCOPES, SWAP_SCOPES } from "./apiKeyVerification.js";

/**
 * Each has the `label` a sentence names it by. A keyed toolset needs a SODAX API key with its `scopes`, has a kill
 * switch (`envFlag`, read as `defaultOn` when unset or empty), and its tools are counted and listed under `module`.
 */
export const TOOLSETS = {
  builder: { keyed: false, label: "builder" },
  swap: {
    keyed: true,
    label: "swap",
    module: "swap",
    scopes: SWAP_SCOPES,
    envFlag: "SODAX_SWAP_TOOLS_ENABLED",
    defaultOn: true,
  },
  bridge: {
    keyed: true,
    label: "bridge",
    module: "bridge",
    scopes: BRIDGE_SCOPES,
    envFlag: "SODAX_BRIDGE_TOOLS_ENABLED",
    defaultOn: false,
  },
  // A vault deposit or withdraw is an intent the swap service runs, under the same key scopes as a swap.
  leverage: {
    keyed: true,
    label: "leverage",
    module: "leverage",
    scopes: SWAP_SCOPES,
    envFlag: "SODAX_LEVERAGE_TOOLS_ENABLED",
    defaultOn: false,
  },
  // No service checks a money market scope: the key only says who the caller is, under the swap's scopes as leverage.
  // The builder's money market reads already hold the module `moneyMarket`: these tools get their own.
  moneyMarket: {
    keyed: true,
    label: "money market",
    module: "moneyMarketActions",
    scopes: SWAP_SCOPES,
    envFlag: "SODAX_MONEY_MARKET_TOOLS_ENABLED",
    defaultOn: false,
  },
} as const;

export type ToolsetName = keyof typeof TOOLSETS;
export type KeyedToolset = {
  [Name in ToolsetName]: (typeof TOOLSETS)[Name] extends { keyed: true } ? Name : never;
}[ToolsetName];

export type Toolsets = Record<ToolsetName, boolean>;
/** The server's kill switches: whether it serves each keyed toolset. */
export type Switches = Record<KeyedToolset, boolean>;

export const TOOLSET_NAMES = Object.keys(TOOLSETS) as ToolsetName[];

/** A toolset as a sentence names it: its name, spelled out where that is two words. */
export const toolsetLabel = (toolset: ToolsetName): string => TOOLSETS[toolset].label;

/** The token list each keyed toolset's tools take their tokens from: the leverage tools take the swap's. */
export const TOKEN_PURPOSE = {
  swap: "swap",
  bridge: "bridge",
  leverage: "swap",
  moneyMarket: "moneyMarket",
} as const satisfies Record<KeyedToolset, KeyedToolset>;

/** A token list by the toolset whose it is: what the token tools' `for` names. */
export type TokenPurpose = (typeof TOKEN_PURPOSE)[KeyedToolset];

export const isTokenPurpose = (value: unknown): value is TokenPurpose =>
  Object.values<unknown>(TOKEN_PURPOSE).includes(value);

export const isKeyed = (toolset: ToolsetName): toolset is KeyedToolset => TOOLSETS[toolset].keyed;

/** The toolsets that need a SODAX API key, each checked against its own scopes. */
export const KEYED_TOOLSETS: readonly KeyedToolset[] = TOOLSET_NAMES.filter(isKeyed);

/** A value per toolset, in table order. */
export function perToolset<T>(value: (toolset: ToolsetName) => T): Record<ToolsetName, T> {
  return Object.fromEntries(TOOLSET_NAMES.map(toolset => [toolset, value(toolset)])) as Record<ToolsetName, T>;
}

/** A value per keyed toolset, in table order. */
export function perKeyedToolset<T>(value: (toolset: KeyedToolset) => T): Record<KeyedToolset, T> {
  return Object.fromEntries(KEYED_TOOLSETS.map(toolset => [toolset, value(toolset)])) as Record<KeyedToolset, T>;
}

export const TOOLSET_SCOPES: Record<KeyedToolset, readonly string[]> = perKeyedToolset(
  toolset => TOOLSETS[toolset].scopes,
);

/**
 * One kill switch from its env var: unset or empty is the toolset's default, `true` serves its tools, `false` turns
 * them off (`SODAX_SWAP_TOOLS_ENABLED` is on by default, `SODAX_BRIDGE_TOOLS_ENABLED`,
 * `SODAX_LEVERAGE_TOOLS_ENABLED` and `SODAX_MONEY_MARKET_TOOLS_ENABLED` off).
 */
export function readSwitch(toolset: KeyedToolset, env: NodeJS.ProcessEnv): boolean {
  const { envFlag, defaultOn } = TOOLSETS[toolset];
  const flag = env[envFlag]?.trim().toLowerCase() || String(defaultOn);
  if (flag === "true" || flag === "false") return flag === "true";
  throw new Error(`${envFlag} must be "true" or "false"`);
}

/** Every kill switch, read once at boot; a value that is neither `true` nor `false` stops the server. */
export function readSwitches(env: NodeJS.ProcessEnv): Switches {
  return perKeyedToolset(toolset => readSwitch(toolset, env));
}
