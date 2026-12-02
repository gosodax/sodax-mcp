/** One side of a swap or a bridge as the user names it, and the addresses preparing one needs. */

import { sameHex as same } from "../../constants.js";
import { packagedToken, stellarRecipientCheckable } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { configDisagrees } from "./chain.js";
import { ActionError, type Product } from "./errors.js";
import { ask } from "./recovery.js";
import { resolveExactly } from "./resolver.js";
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
  return new ActionError("INVALID_ADDRESS", `Preparing a ${product} needs ${missing.join(" and ")}.`, {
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
  const config = catalog.chains[resolution.chain.key];
  if (!config) throw new ActionError("UPSTREAM_UNAVAILABLE", "The SODAX chain config doesn't describe that chain.");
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
