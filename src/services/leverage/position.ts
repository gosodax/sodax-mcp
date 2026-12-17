/**
 * What a wallet holds in the vaults. Shares never sit in the wallet: they sit in the user's hub wallet, which the
 * chain and the address deposited from both derive, so the same address holds them separately per chain and can only
 * withdraw them from that chain. Without a chain, every chain the address could have deposited from is read.
 */

import { HUB_CHAIN_KEY } from "@sodax/types";
import { ActionError } from "../shared/errors.js";
import { getSwapCatalog } from "../shared/intent/catalog.js";
import { hubWalletOf } from "../shared/intent/prepare.js";
import { catalogChains, checkAddress, resolveChain } from "../shared/resolver.js";
import { rejectHex64 } from "../shared/secrets.js";
import { pinnedSourceOf } from "../shared/sources/index.js";
import { formatUnits } from "../shared/units.js";
import { usdValue } from "../shared/usd.js";
import { encodeRecipient, hubBalances } from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { STARTS, leverageOn } from "./families.js";
import { previewRedeem } from "./leverageApi.js";
import { VAULTS, type Vault } from "./vaults.js";

/** Shares of one vault, held through one chain's hub wallet. */
export interface PositionRow {
  /** The chain the shares were deposited from, and can only be withdrawn from. */
  chain: ChainInfo;
  vault: string;
  shares: string;
  /** What they redeem for now, in the vault's asset, and its USD value. */
  asset: { amount: string; symbol: string };
  usd: string | null;
}

export interface Positions {
  address: string;
  /** The chains read: the one asked for, or every one the address could have deposited from. */
  chainsRead: ChainInfo[];
  /** Holdings only: a vault with no shares is left out. */
  rows: PositionRow[];
}

function startsDeposits(chain: ChainInfo): boolean {
  const source = pinnedSourceOf(chain.key);
  return source !== undefined && leverageOn(source.adapter.family, "deposit");
}

/** The chains a vault deposit starts from that take this address. */
async function depositChains(address: string): Promise<ChainInfo[]> {
  const catalog = await getSwapCatalog();
  return catalogChains(catalog, true).filter(chain => startsDeposits(chain) && encodeRecipient(chain.key, address));
}

/**
 * The signer's hub wallets, one per chain a vault deposit starts from that takes its address: a deposit's result names
 * the one it went through, and none of them is a wallet a payout can reach.
 */
export async function depositHubWallets(address: string): Promise<string[]> {
  return Promise.all((await depositChains(address)).map(chain => hubWalletOf(chain.key, address)));
}

/** Each hub wallet's shares of each vault, `[i][j]` for `hubWallets[i]` and `vaults[j]`. */
const shareBalances = (hubWallets: string[], vaults: readonly Vault[]) =>
  hubBalances(
    hubWallets,
    vaults.map(vault => vault.address),
  ).catch(() => {
    throw new ActionError("CHAIN_UNAVAILABLE", "Couldn't read the vault shares on the SODAX hub right now.", {
      details: { chainKey: HUB_CHAIN_KEY },
    });
  });

// Less than a cent is dust a withdraw can't move.
const DUST_USD = 0.01;

/**
 * A holding's row, or none for dust: nothing to redeem, or a priced value under a cent, judged before it is rounded.
 * A price of zero is no price: the holding is shown.
 */
async function rowOf(chain: ChainInfo, vault: Vault, shares: bigint): Promise<PositionRow | undefined> {
  const assets = await previewRedeem(vault.address, shares);
  const amount = formatUnits(assets, vault.asset.decimals);
  const usd = await usdValue(vault.asset.address, amount);
  if (assets === 0n || (usd !== null && usd > 0 && usd < DUST_USD)) return undefined;
  return {
    chain,
    vault: vault.name,
    shares: formatUnits(shares, vault.shareDecimals),
    asset: { amount, symbol: vault.asset.symbol },
    usd: usd !== null && usd > 0 ? usd.toFixed(2) : null,
  };
}

/**
 * What `address` holds in each vault (or in `only`), through `chain`'s hub wallet or every chain it could have
 * deposited from.
 */
export async function positions(given: string, chain?: string, only?: Vault): Promise<Positions> {
  // Checked before any read, as every address is: a 64-hex value may be a private key.
  const asked = chain ? resolveChain(await getSwapCatalog(), chain, true, "chain") : undefined;
  if (asked && !startsDeposits(asked)) {
    throw new ActionError(
      "UNSUPPORTED_SOURCE",
      `No vault deposit starts from ${asked.name}, so nothing is held through it.`,
      {
        explain: STARTS,
        details: { chainKey: asked.key },
      },
    );
  }
  if (!asked) rejectHex64(given, "address", "any chain a deposit starts from", "address", "leverage");
  const address = asked ? checkAddress(given, asked, "address", "leverage") : given;
  const chainsRead = asked ? [asked] : await depositChains(address);
  if (chainsRead.length === 0) {
    throw new ActionError("INVALID_ADDRESS", "That address isn't one a vault deposit starts from.", {
      details: { field: "address" },
    });
  }
  const vaults = only ? [only] : VAULTS;
  const hubWallets = await Promise.all(chainsRead.map(read => hubWalletOf(read.key, address)));
  const balances = await shareBalances(hubWallets, vaults);
  const held = chainsRead.flatMap((read, i) =>
    vaults.flatMap((vault, j) => (balances[i][j] > 0n ? [{ chain: read, vault, shares: balances[i][j] }] : [])),
  );
  const rows = (await Promise.all(held.map(({ chain: read, vault, shares }) => rowOf(read, vault, shares)))).filter(
    row => row !== undefined,
  );
  return { address, chainsRead, rows };
}

/** The hub wallet `address` deposited into from `chain`, and the shares of `vault` it holds, in base units. */
export async function sharesHeld(
  chain: ChainInfo,
  address: string,
  vault: Vault,
): Promise<{ hubWallet: string; shares: bigint }> {
  const hubWallet = await hubWalletOf(chain.key, address);
  const [[shares]] = await shareBalances([hubWallet], [vault]);
  return { hubWallet, shares };
}
