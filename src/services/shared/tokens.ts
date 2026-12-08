/**
 * The swap catalog: the Swaps API's token list, with each chain's native token
 * marked and its family and id taken from the live chain config. Fetched together and cached.
 *
 * Every string here ends up in what the agent reads, so a chain or token that
 * doesn't look like one is dropped rather than passed on.
 */

import { spokeChainConfig } from "@sodax/types";
import { z } from "zod";
import { CACHE_DURATION_MS, CHAIN_KEY_PATTERN, EVM_ADDRESS_PATTERN, ZERO_ADDRESS_PATTERN } from "../../constants.js";
import { logger } from "../logger.js";
import { getRequestContext, runWithRequestContext, withoutCredentials } from "../requestContext.js";
import { getAllChainsConfigs } from "../sodaxApi.js";
import { ActionError, type Product } from "./errors.js";

const SYMBOL_PATTERN = /^[A-Za-z0-9 ._()+-]{1,32}$/;

const tokenSchema = z.object({
  symbol: z.string().regex(SYMBOL_PATTERN),
  // Live names carry "•", "&" and run to ~75 characters; control, format and line/paragraph separators are refused.
  name: z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,128}$/u),
  decimals: z.number().int().min(0).max(255),
  // EVM hex, base58, Sui coin types (`::`), NEAR/Stacks names, Injective denoms (`/`).
  address: z.string().regex(/^[A-Za-z0-9:_/.-]{1,128}$/),
  chainKey: z.string().regex(CHAIN_KEY_PATTERN),
  hubAsset: z.string().regex(EVM_ADDRESS_PATTERN),
  access: z.enum(["withdrawOnly", "depositOnly"]).optional(),
  /** A tokenized stock, ETF or commodity. */
  isRwa: z.boolean().optional(),
});

export type CatalogToken = z.infer<typeof tokenSchema> & { isNative: boolean };

// `type` is the chain family ("EVM" covers Sonic); an EVM chain without a numeric id is dropped.
const chainSchema = z
  .object({
    type: z.string().regex(/^[A-Z]{1,16}$/),
    chainId: z.union([z.number().int().positive(), z.string().regex(CHAIN_KEY_PATTERN)]),
  })
  .refine(chain => chain.type !== "EVM" || typeof chain.chainId === "number");

export type CatalogChain = z.infer<typeof chainSchema> & {
  /**
   * The spoke's asset manager per the live config, `null` if it gives one that isn't an address: quotes pin it from
   * the SDK and only check it agrees, so one that can't is refused rather than skipped.
   */
  swapContract?: string | null;
  /** Its `connection`, likewise. */
  connection?: string | null;
};

// Any family's address as its config spells it: Sui's `<package>::<module>::<object>` is the longest.
const CONFIG_ADDRESS_PATTERN = /^[\x21-\x7e]{1,256}$/;

/**
 * A live config address as given, `null` if it isn't one (an EVM chain's must be an EVM address). None, or the zero
 * address, is no address given.
 */
function configAddress(type: string, value: unknown): string | null | undefined {
  if (value === undefined || value === null || (typeof value === "string" && ZERO_ADDRESS_PATTERN.test(value))) {
    return undefined;
  }
  const valid =
    typeof value === "string" &&
    CONFIG_ADDRESS_PATTERN.test(value) &&
    (type !== "EVM" || EVM_ADDRESS_PATTERN.test(value));
  return valid ? value : null;
}

/** Tokens by chain key, and each chain's family and id when its config gives them. */
export interface TokenCatalog {
  /** The toolset the catalog serves, which its lookups' failures name. */
  product: Product;
  tokens: Record<string, CatalogToken[]>;
  chains: Record<string, CatalogChain>;
  /** A chain's native token `tokens` leaves out (the bridge's has no vault for ICX): only its gas is read in it. */
  natives?: Record<string, CatalogToken>;
}

/** A swap deposits the token sent into its hub vault and withdraws the one received. */
export function canUseAs(token: CatalogToken, side: "from" | "to"): boolean {
  return token.access !== (side === "from" ? "withdrawOnly" : "depositOnly");
}

export function parseCatalog(rawTokens: unknown, rawConfigs: unknown, product: Product = "swap"): TokenCatalog {
  const configs = asRecord(rawConfigs);
  const catalog: TokenCatalog = { product, tokens: {}, chains: {} };
  let dropped = 0;
  for (const [chainKey, list] of Object.entries(asRecord(rawTokens))) {
    const entries = Array.isArray(list) ? list : [];
    if (!CHAIN_KEY_PATTERN.test(chainKey)) {
      dropped += entries.length;
      continue;
    }
    const config = asRecord(configs[chainKey]);
    const chain = chainSchema.safeParse(config.chain);
    if (chain.success) {
      const addresses = asRecord(config.addresses);
      const swapContract = configAddress(chain.data.type, addresses.assetManager);
      const connection = configAddress(chain.data.type, addresses.connection);
      catalog.chains[chainKey] = {
        ...chain.data,
        ...(swapContract !== undefined && { swapContract }),
        ...(connection !== undefined && { connection }),
      };
    }
    const nativeAddress = typeof config.nativeToken === "string" ? canonicalAddress(config.nativeToken) : undefined;
    catalog.tokens[chainKey] = entries.flatMap(entry => {
      const parsed = tokenSchema.safeParse(entry);
      if (!parsed.success) {
        dropped++;
        return [];
      }
      return [{ ...parsed.data, isNative: canonicalAddress(parsed.data.address) === nativeAddress }];
    });
  }
  if (dropped > 0) logger.warn({ dropped }, "Dropped swap tokens that failed validation");
  return catalog;
}

/** The chain's native coin as the catalog lists it, if it marks one. */
export function nativeToken(catalog: TokenCatalog, chainKey: string): CatalogToken | undefined {
  return catalog.tokens[chainKey]?.find(token => token.isNative);
}

// The shape the packaged config has; only what's read is named.
const packagedChains = spokeChainConfig as Record<string, { supportedTokens?: Record<string, unknown> }>;

/**
 * A catalog built from the SDK's packaged config, with each chain's native coin it leaves out as `natives`: the wallet
 * pays gas in it, listed or not.
 */
export function withNatives(catalog: TokenCatalog): TokenCatalog {
  const chainKeys = Object.keys(catalog.tokens);
  const all = parseCatalog(
    Object.fromEntries(chainKeys.map(key => [key, Object.values(packagedChains[key]?.supportedTokens ?? {})])),
    spokeChainConfig,
    catalog.product,
  );
  const natives = Object.fromEntries(
    chainKeys.flatMap(chainKey => {
      const native = nativeToken(catalog, chainKey) ? undefined : nativeToken(all, chainKey);
      return native ? [[chainKey, native]] : [];
    }),
  );
  return { ...catalog, natives };
}

/** The token at `address` on `chainKey`, if the catalog lists it, however the address is spelled. */
export function findToken(catalog: TokenCatalog, chainKey: string, address: string): CatalogToken | undefined {
  const wanted = canonicalAddress(address);
  return catalog.tokens[chainKey]?.find(token => canonicalAddress(token.address) === wanted);
}

/**
 * One spelling per address: hex addresses (EVM, ICON `cx`, Injective `peggy0x` and
 * `ibc/` denoms) in lower case, a Sui coin type's package id without leading zeros
 * (`0x2::sui::SUI`). Everything else (base58, names) is exact.
 */
function canonicalAddress(address: string): string {
  if (/^(0x|cx|peggy0x)[0-9a-f]{40}$/i.test(address) || /^ibc\/[0-9a-f]{64}$/i.test(address)) {
    return address.toLowerCase();
  }
  const coinType = /^0x([0-9a-f]{1,64})(::.+)$/i.exec(address);
  if (coinType) return `0x${coinType[1].toLowerCase().replace(/^0+(?=.)/, "")}${coinType[2]}`;
  return address;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
