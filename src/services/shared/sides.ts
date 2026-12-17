/** One side of a swap or a bridge as the user names it, the addresses preparing one needs, and the user's hub wallets. */

import { HUB_CHAIN_KEY } from "@sodax/types";
import { EVM_ADDRESS_PATTERN, sameHex as same } from "../../constants.js";
import { isHubWallet, packagedToken, stellarRecipientCheckable, userHubWallet } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { chainRead, configDisagrees, sourceChainFor } from "./chain.js";
import { ActionError, NOUN, type Product } from "./errors.js";
import { ask } from "./recovery.js";
import { checkAddress, resolveExactly, toChain } from "./resolver.js";
import type { Source } from "./sources/types.js";
import { type CatalogChain, type CatalogToken, type TokenCatalog, canUseAs } from "./tokens.js";

export type AddressField = "fromAddress" | "toAddress";

// Where EVM tokens are sent to burn them; `checkAddress` refuses the zero address already.
export const EVM_BURN_ADDRESS = "0x000000000000000000000000000000000000dEaD";

/** How the agent asks the user for a missing address. */
export const addressAsk = (field: AddressField, fromChain: string, toChain: string) =>
  field === "fromAddress" ? `fromAddress (their wallet on ${fromChain})` : `toAddress (their address on ${toChain})`;

/** A `prepare` call without an address it needs, named in `field` (the first) like any other bad address. */
export function addressesNeeded(
  missing: AddressField[],
  from: ChainInfo,
  to: ChainInfo,
  product: Product,
): ActionError {
  const asks = missing.map(field => addressAsk(field, from.name, to.name));
  const [first, ...more] = missing;
  return new ActionError("INVALID_ADDRESS", `Preparing a ${NOUN[product]} needs ${missing.join(" and ")}.`, {
    explain: `${more.length > 0 ? "They are" : "It is"} ${asks.join(" and ")}.`,
    details: { field: first, missing },
    recovery: ask(first, ...more),
  });
}

/** One side as the user names it, usable on that side, its chain described by the catalog. */
export function resolveSide(
  catalog: TokenCatalog,
  chain: string,
  token: string,
  side: "from" | "to",
): { chain: ChainInfo; token: CatalogToken; config: CatalogChain } {
  const resolution = resolveExactly(catalog, chain, token, `${side}Token`, side);
  if (!canUseAs(resolution.token, side)) {
    const { symbol } = resolution.token;
    throw new ActionError("RESTRICTED_TOKEN", `${symbol} on ${resolution.chain.name} can't be used on that side.`, {
      details: { side, field: `${side}Token` },
      recovery: ask(`${side}Token`),
    });
  }
  const config = chainConfigOf(catalog, resolution.chain.key);
  // A recipient that can't hold the token would strand the swap's output, so an unchecked one isn't quoted.
  if (side === "to" && config.type === "STELLAR" && !stellarRecipientCheckable(resolution.token.address)) {
    const { symbol } = resolution.token;
    throw new ActionError("RESTRICTED_TOKEN", `This server can't check that a Stellar account can receive ${symbol}.`, {
      explain: `A ${catalog.product} to ${symbol} on Stellar isn't available here for now.`,
      details: { side, field: `${side}Token` },
      recovery: ask(`${side}Token`),
    });
  }
  // The amount is scaled by these decimals and the intent checked against this hub asset.
  const { decimals, hubAsset, address } = resolution.token;
  const packaged = packagedToken(resolution.chain.key, address);
  if (packaged && (packaged.decimals !== decimals || !same(packaged.hubAsset, hubAsset))) {
    throw configDisagrees(resolution.chain.key, `${side}Token`, address);
  }
  return { ...resolution, config };
}

/**
 * The source a side starts from, as the SDK config pins it, on that side's chain. Five EVM chains share one asset
 * manager, so the live chain id must agree with the pinned one.
 */
export function sourceFor(
  catalog: TokenCatalog,
  { chain, config }: { chain: ChainInfo; config: CatalogChain },
): Source {
  const source = { ...sourceChainFor(catalog, chain), chain };
  if (source.chainId !== undefined && config.chainId !== source.chainId) throw configDisagrees(chain.key, "chainId");
  return source;
}

/** The live config of a chain the catalog lists. */
export function chainConfigOf(catalog: TokenCatalog, chainKey: string): CatalogChain {
  const config = catalog.chains[chainKey];
  if (!config) throw new ActionError("UPSTREAM_UNAVAILABLE", "The SODAX chain config doesn't describe that chain.");
  return config;
}

/** The sender's address, as the chain spells it, and one its source family can send from, given as `field`. */
export function checkSenderAddress(
  address: string,
  chain: ChainInfo,
  source: Source,
  product: Product,
  field = "fromAddress",
): string {
  const sender = checkAddress(address, chain, field, product);
  source.adapter.checkSender?.(sender, product, field);
  return sender;
}

/** A recipient on an EVM chain that burns what it receives, named in `field`: nobody signs for it, so nothing comes back. */
export function checkNotBurnAddress(address: string, chain: ChainInfo, chainType: string, field: string): void {
  if (chainType !== "EVM" || !same(address, EVM_BURN_ADDRESS)) return;
  throw new ActionError("INVALID_ADDRESS", `That address burns whatever it receives on ${chain.name}.`, {
    details: { field },
    recovery: ask(field),
  });
}

/** The hub wallet SODAX keeps for `address` on `chainKey`: an intent's creator, a deposit's recipient, a position. */
export const hubWalletOf = (chainKey: string, address: string): Promise<string> =>
  userHubWallet(chainKey, address).catch(() => {
    throw new ActionError("UPSTREAM_UNAVAILABLE", "Couldn't look up the user's SODAX hub wallet.");
  });

/** The hub wallets of `address`, one per chain of `chains`, in that order. */
export const hubWalletsOf = (chains: readonly ChainInfo[], address: string): Promise<string[]> =>
  Promise.all(chains.map(chain => hubWalletOf(chain.key, address)));

/**
 * A recipient that is a SODAX account (hub wallet), named in `field`: no key signs for one, so what goes to it can't be
 * taken back out with these tools. The signer's own on every chain `chainsOf` gives are refused (results name them,
 * deployed or not); anyone else's is told by its code on the hub once deployed. A failed read of the hub is
 * `CHAIN_UNAVAILABLE`, never a wallet.
 */
export async function checkNotHubWallet(
  address: string,
  signer: string,
  chainsOf: (signer: string) => ChainInfo[] | Promise<ChainInfo[]>,
  field: string,
): Promise<void> {
  // A hub wallet is an EVM address: no other spelling is one, and nothing is read for one.
  if (!EVM_ADDRESS_PATTERN.test(address)) return;
  const anyones = chainRead(toChain(HUB_CHAIN_KEY), () => isHubWallet(address));
  anyones.catch(() => {});
  const own = await hubWalletsOf(await chainsOf(signer), signer);
  const whose = own.some(wallet => same(wallet, address)) ? "the signing wallet's" : (await anyones) && "a";
  if (!whose) return;
  throw new ActionError("INVALID_ADDRESS", `That is ${whose} SODAX account (hub wallet), not a wallet.`, {
    explain:
      "No key signs for it, so what goes to it can't be taken back out with these tools: name the user's own wallet.",
    details: { field },
    recovery: ask(field),
  });
}

/**
 * The sender and the recipient a call gives, checked, and the ones still needed to prepare. An EVM sender's address is
 * theirs on an EVM destination too, so the recipient defaults to it; any other pair needs the recipient given. A
 * recipient that burns what it receives is refused, the sender's own included: a placeholder sender pays it.
 */
export function resolveAddresses(
  given: { fromAddress?: string; toAddress?: string },
  {
    from,
    to,
    source,
    product,
  }: { from: ChainInfo; to: { chain: ChainInfo; config: CatalogChain }; source: Source; product: Product },
): { fromAddress?: string; toAddress?: string; missing: AddressField[] } {
  const defaultsToSender = to.config.type === "EVM" && source.adapter.family === "EVM";
  const fromAddress = given.fromAddress ? checkSenderAddress(given.fromAddress, from, source, product) : undefined;
  const toAddress = given.toAddress
    ? checkAddress(given.toAddress, to.chain, "toAddress", product)
    : defaultsToSender
      ? fromAddress
      : undefined;
  if (toAddress !== undefined) {
    checkNotBurnAddress(toAddress, to.chain, to.config.type, given.toAddress ? "toAddress" : "fromAddress");
  }
  const missing: AddressField[] = [];
  if (!fromAddress) missing.push("fromAddress");
  if (!toAddress && !defaultsToSender) missing.push("toAddress");
  return { fromAddress, toAddress, missing };
}
