/**
 * Quote a vault deposit or withdraw and, given the addresses, build what the wallet signs. Both are intents, as a swap
 * is: a deposit swaps a token into the vault's shares, which the user's hub wallet receives; a withdraw swaps those
 * shares out to a token on any chain, the wallet signing a message that has its hub wallet create the intent.
 *
 * Both run the swap's skeleton (`shared/intent/prepare.ts`): room in the store, the price, the build, the intent
 * checked field by field, the steps, the record. Nothing here signs, holds funds or submits anything.
 */

import { HUB_CHAIN_KEY } from "@sodax/types";
import type { PartnerFee } from "../partnerFee.js";
import { checkPinnedConfig, isHubSource } from "../shared/chain.js";
import { checkRecipient } from "../shared/destination.js";
import { ActionError } from "../shared/errors.js";
import { getSwapCatalog } from "../shared/intent/catalog.js";
import {
  type IntentSummary,
  type Leg,
  type PriceArgs,
  type Priced,
  type ReadyIntent,
  checkIntent,
  hubWalletOf,
  keepIntent,
  legOf,
  priceIntent,
} from "../shared/intent/prepare.js";
import { zeroOutput } from "../shared/intent/pricing.js";
import type { IntentOperation } from "../shared/intent/records.js";
import { intentToken } from "../shared/intent/verify.js";
import { ask, pickOr } from "../shared/recovery.js";
import { resolveChain, toChain } from "../shared/resolver.js";
import {
  type AddressField,
  addressesNeeded,
  chainConfigOf,
  checkNotHubWallet,
  checkSenderAddress,
  resolveAddresses,
  resolveSide,
} from "../shared/sides.js";
import { formatUnits, parseUnits } from "../shared/units.js";
import { usdValue } from "../shared/usd.js";
import type { ChainInfo } from "../sodaxApi.js";
import { checkWithdrawTo, leverageSource } from "./families.js";
import { LEVERAGE } from "./flow.js";
import {
  type DepositRequest,
  buildDeposit,
  buildDepositApprove,
  buildWithdraw,
  checkDepositAllowance,
  getDepositQuote,
  getWithdrawQuote,
  previewWithdraw,
} from "./leverageApi.js";
import { depositHubWallets, positions, sharesHeld } from "./position.js";
import { type Vault, type VaultFacts, resolveVault, vaultFacts, withVaultSize } from "./vaults.js";

export type Operation = IntentOperation;
/** How a withdraw's amount is counted: in shares, in the vault's asset, or in USD. */
export type WithdrawUnit = "shares" | "asset" | "usd";

interface Common {
  vault: string;
  fromChain: string;
  fromAddress?: string;
  slippageBps?: number;
  deadlineMinutes?: number;
  /** `price` builds and holds nothing; `prepare` needs the addresses. */
  mode: "price" | "prepare";
}

export interface DepositInput extends Common {
  fromToken: string;
  amount: string;
}

export interface WithdrawInput extends Common {
  /** In `unit`, or `"max"` for every share the hub wallet holds. */
  amount: string;
  unit: WithdrawUnit;
  toChain: string;
  toToken: string;
  toAddress?: string;
}

type Summary = IntentSummary & {
  operation: Operation;
  vault: { name: string; address: string; asset: string; netAprPercent: number | null; totalAssetsUsd: string | null };
};

export type LeverageQuote =
  | (Summary & {
      status: "price";
      prepareNeeds: AddressField[];
      /** The addresses given, which preparing takes again. */
      fromAddress?: string;
      toAddress?: string;
    })
  /** A deposit's `toAddress` is the user's hub wallet, where the shares go. */
  | ReadyIntent<Summary>;

/** The vault's rates and holdings, or nothing if they can't be read: they never fail a quote. */
const readFacts = (vault: Vault) => vaultFacts(vault).catch(() => undefined);

const shareLeg = (vault: Vault, chain: ChainInfo): Leg => ({
  chain,
  symbol: vault.name,
  address: vault.address,
  decimals: vault.shareDecimals,
  hubAsset: vault.address,
});

/**
 * The shared price, with what a vault adds: its net APR, which the quote's question names when negative. A failed APR
 * read leaves it out rather than failing the quote. `read` is the vault's read, if the caller started it.
 */
async function price(
  operation: Operation,
  vault: Vault,
  args: Omit<PriceArgs, "verb">,
  read: Promise<VaultFacts | undefined> = readFacts(vault),
): Promise<{ priced: Priced; summary: Summary }> {
  const [priced, facts] = await Promise.all([priceIntent(LEVERAGE, { ...args, verb: operation }), read]);
  const about = {
    name: vault.name,
    address: vault.address,
    asset: vault.asset.symbol,
    netAprPercent: facts?.netAprPercent ?? null,
    totalAssetsUsd: facts?.totalAssets.usd ?? null,
  };
  return { priced, summary: { ...priced.summary, operation, vault: about } };
}

// ── Deposit ─────────────────────────────────────────────────────────────

/** A token on a chain into a vault: the shares go to the user's hub wallet, so the user names no recipient. */
export async function quoteDeposit(input: DepositInput, partnerFee?: PartnerFee): Promise<LeverageQuote> {
  const vault = resolveVault(input.vault);
  const catalog = await getSwapCatalog();
  const side = resolveSide(catalog, input.fromChain, input.fromToken, "from");
  const source = leverageSource(catalog, side, "deposit");
  const from = legOf(side);
  const to = shareLeg(vault, toChain(HUB_CHAIN_KEY));
  const amount = parseUnits(input.amount, from.decimals);
  const fromAddress = input.fromAddress
    ? checkSenderAddress(input.fromAddress, side.chain, source, "leverage")
    : undefined;
  const prepareNeeds: AddressField[] = fromAddress ? [] : ["fromAddress"];
  if (input.mode === "prepare" && !fromAddress) throw addressesNeeded(prepareNeeds, side.chain, to.chain, "leverage");
  // Only a prepare reserves room, so watching a price can't use up the key's open quotes.
  const ready = input.mode === "prepare" && fromAddress !== undefined;
  if (ready) await LEVERAGE.records.checkRoom();

  const { priced, summary } = await price("deposit", vault, {
    from,
    to,
    amount,
    partnerFee,
    quote: () =>
      getDepositQuote({
        vault: vault.address,
        tokenSrc: from.address,
        tokenSrcChainKey: side.chain.key,
        amount,
        partnerFee,
      }),
    ...(ready && { prepare: { source, deadlineMinutes: input.deadlineMinutes } }),
    slippageBps: input.slippageBps,
  });
  const { deadline } = priced;
  if (!ready || deadline === undefined) {
    return { status: "price", ...summary, prepareNeeds, ...(fromAddress && { fromAddress }) };
  }

  checkPinnedConfig(side.chain.key, side.config, source);
  const request: DepositRequest = {
    vault: vault.address,
    srcChainKey: side.chain.key,
    srcAddress: fromAddress,
    inputToken: from.address,
    inputAmount: amount,
    minOutputAmount: priced.minOutput,
    deadline,
    partnerFee,
  };
  // A native token needs no approval. The hub wallet, where the shares go, is the intent's creator and recipient.
  const [built, approved, hubWallet] = await Promise.all([
    buildDeposit(request),
    side.token.isNative || checkDepositAllowance(request),
    hubWalletOf(side.chain.key, fromAddress),
  ]);
  checkIntent(
    {
      inputAmount: amount - priced.fee,
      minOutputAmount: priced.minOutput,
      deadline,
      srcChainKey: side.chain.key,
      srcAddress: fromAddress,
      dstChainKey: HUB_CHAIN_KEY,
      dstAddress: hubWallet,
      inputToken: intentToken(side.chain.key, side.token),
      outputToken: vault.address,
      ...(partnerFee && { partnerFee: { amount: priced.fee, address: partnerFee.address } }),
      hubWallet,
      createdBySigner: isHubSource(source),
    },
    built,
  );
  // The token leaves the wallet as a swap's does: the same steps, checked the same way, the last one a deposit.
  const prepared = await source.adapter.prepareSwap(source, {
    kind: "deposit",
    request,
    built,
    approved,
    symbol: from.symbol,
    decimals: from.decimals,
    buildApprove: () => buildDepositApprove(request),
  });
  const kept = await keepIntent(LEVERAGE, priced, {
    deadline,
    deadlineMinutes: input.deadlineMinutes,
    source,
    to,
    fromAddress,
    toAddress: hubWallet,
    recipient: "not_needed",
    built,
    prepared,
    mark: { operation: "deposit", vault: vault.address },
  });
  return { ...summary, ...kept };
}

// ── Withdraw ────────────────────────────────────────────────────────────

const isMax = (amount: string) => amount.trim().toLowerCase() === "max";

/** The shares an amount in `unit` names, at the vault's rate now. */
async function sharesFor(vault: Vault, amount: string, unit: WithdrawUnit): Promise<bigint> {
  if (unit === "shares") return parseUnits(amount, vault.shareDecimals);
  if (unit === "asset") return previewWithdraw(vault.address, parseUnits(amount, vault.asset.decimals));
  const dollars = parseUnits(amount, 2);
  const perAsset = await usdValue(vault.asset.address, "1");
  if (perAsset === null || perAsset <= 0) {
    throw new ActionError("INVALID_AMOUNT", `There's no USD price for ${vault.asset.symbol} now to count the shares.`, {
      explain: `The amount is needed in shares (unit "shares") or in ${vault.asset.symbol} (unit "asset") instead.`,
      details: { field: "unit" },
      // Asked for together: without a price the dollars given can't be turned into either.
      recovery: ask("amount", { name: "unit", format: '"shares" or "asset"' }),
    });
  }
  const assets = (Number(dollars) / 100 / perAsset).toFixed(Math.min(vault.asset.decimals, 12));
  return previewWithdraw(vault.address, parseUnits(assets, vault.asset.decimals));
}

/** No shares through this chain: where this address does hold them, as the choices, since only there can it withdraw. */
async function noShares(vault: Vault, chain: ChainInfo, address: string): Promise<ActionError> {
  const read = await positions(address, undefined, vault)
    .then(({ rows }) => rows.filter(row => row.chain.key !== chain.key))
    .catch(() => undefined);
  const elsewhere = read ?? [];
  const where =
    read === undefined
      ? "Where else this address holds them couldn't be read now: ask which chain it deposited from."
      : elsewhere.length > 0
        ? "error.details.heldOn lists where this address holds them."
        : "This address holds none through any chain a deposit starts from.";
  return new ActionError("NO_SHARES", `That address holds no ${vault.name} through ${chain.name}.`, {
    explain: `Shares can only be withdrawn from the chain and address that deposited them. ${where}`,
    details: {
      field: "fromChain",
      heldOn: elsewhere.map(row => ({ chain: row.chain.key, shares: row.shares })),
    },
    recovery:
      read === undefined
        ? ask("fromChain")
        : elsewhere.length > 0
          ? pickOr(
              "fromChain",
              elsewhere.map(row => ({
                label: `${row.chain.name}: ${row.shares} ${vault.name}`,
                args: { fromChain: row.chain.key },
              })),
            )
          : { kind: "end" },
  });
}

const moreThanHeld = (vault: Vault, held: bigint) => {
  const shares = formatUnits(held, vault.shareDecimals);
  return new ActionError("INVALID_AMOUNT", `That is more than the ${shares} ${vault.name} this address holds there.`, {
    details: { field: "amount", held: shares },
    recovery: pickOr("amount", [{ label: `All ${shares} ${vault.name}`, args: { amount: "max" } }]),
  });
};

const maxNeedsSender = () =>
  new ActionError("INVALID_ADDRESS", 'A withdraw of "max" needs fromAddress: the shares held are read from it.', {
    details: { field: "fromAddress" },
    recovery: ask("fromAddress"),
  });

/** The sender, the hub wallet it deposited into, and that wallet's shares of the vault, in base units. */
interface Holding {
  fromAddress: string;
  hubWallet: string;
  shares: bigint;
}

/**
 * The shares a withdraw sells and, given the sender, what its hub wallet holds. Holding none is the first answer,
 * before any trouble counting the amount; "max" is every share held, so it needs the sender.
 */
async function sharesToSell(
  vault: Vault,
  chain: ChainInfo,
  { amount, unit }: Pick<WithdrawInput, "amount" | "unit">,
  sender: string | undefined,
): Promise<{ shares: bigint; holding?: Holding }> {
  const max = isMax(amount);
  if (max && !sender) throw maxNeedsSender();
  const [held, asked] = await Promise.allSettled([
    sender ? sharesHeld(chain, sender, vault).then(read => ({ fromAddress: sender, ...read })) : undefined,
    max ? undefined : sharesFor(vault, amount, unit),
  ]);
  if (held.status === "rejected") throw held.reason;
  const holding = held.value;
  if (holding?.shares === 0n) throw await noShares(vault, chain, holding.fromAddress);
  if (asked.status === "rejected") throw asked.reason;
  const shares = asked.value ?? holding?.shares ?? 0n;
  if (shares === 0n) throw zeroOutput(false);
  if (holding && shares > holding.shares) throw moreThanHeld(vault, holding.shares);
  return { shares, holding };
}

/**
 * A prepare's sender, hub wallet and recipient, once the store has room. `notHub` refuses any hub wallet of the signer's
 * as the recipient (a deposit's result names one; a withdraw paid there reaches no wallet), awaited before the build.
 */
async function readyToSign(holding: Holding | undefined, toAddress: string | undefined, needed: () => ActionError) {
  if (!holding || !toAddress) throw needed();
  await LEVERAGE.records.checkRoom();
  const notHub = checkNotHubWallet(toAddress, () => depositHubWallets(holding.fromAddress), "toAddress");
  notHub.catch(() => {});
  return { ...holding, toAddress, notHub };
}

/**
 * A vault's shares out to a token on a chain, signed on the chain and from the address that deposited them: their hub
 * wallet holds the shares and creates the intent, so nothing leaves the user's wallet.
 */
export async function quoteWithdraw(input: WithdrawInput): Promise<LeverageQuote> {
  const vault = resolveVault(input.vault);
  const catalog = await getSwapCatalog();
  const chain = resolveChain(catalog, input.fromChain, true, "fromChain");
  const config = chainConfigOf(catalog, chain.key);
  const source = leverageSource(catalog, { chain, config }, "withdraw");
  const side = resolveSide(catalog, input.toChain, input.toToken, "to");
  checkWithdrawTo(side.chain);
  const from = shareLeg(vault, chain);
  const to = legOf(side);
  const addresses = resolveAddresses(input, { from: chain, to: side, source, product: "leverage" });
  const needed = () => addressesNeeded(addresses.missing, chain, side.chain, "leverage");
  // The shares are read from the hub wallet only the sender names: a prepare needs it first, and a recipient after them.
  if (input.mode === "prepare" && !addresses.fromAddress) throw needed();
  const { shares, holding } = await sharesToSell(vault, chain, input, addresses.fromAddress);
  const ready = input.mode === "prepare" ? await readyToSign(holding, addresses.toAddress, needed) : undefined;

  // One read for the summary and a no-route refusal alike.
  const read = readFacts(vault);
  const { priced, summary } = await price(
    "withdraw",
    vault,
    {
      from,
      to,
      amount: shares,
      held: holding?.shares,
      // A suggested amount is in shares, whatever unit this call counted its own in.
      ...(input.unit !== "shares" && { pickArgs: { unit: "shares" } }),
      quote: () =>
        getWithdrawQuote({
          vault: vault.address,
          srcChainKey: chain.key,
          tokenDst: to.address,
          tokenDstChainKey: side.chain.key,
          amount: shares,
        }).catch(async (error: unknown) => {
          throw withVaultSize(error, await read);
        }),
      ...(ready && { prepare: { source, deadlineMinutes: input.deadlineMinutes } }),
      slippageBps: input.slippageBps,
    },
    read,
  );
  const { deadline } = priced;
  if (!ready || deadline === undefined) {
    // The addresses given, which preparing takes again: a recipient defaulted to the sender isn't one.
    const given = {
      ...(addresses.fromAddress && { fromAddress: addresses.fromAddress }),
      ...(input.toAddress && { toAddress: addresses.toAddress }),
    };
    return { status: "price", ...summary, prepareNeeds: addresses.missing, ...given };
  }
  const { fromAddress, toAddress, hubWallet } = ready;
  await ready.notHub;

  checkPinnedConfig(chain.key, config, source);
  const [recipient, built] = await Promise.all([
    checkRecipient({
      product: "leverage",
      chainKey: side.chain.key,
      chainType: side.config.type,
      chainName: side.chain.name,
      token: side.token,
      address: toAddress,
      amount: priced.quoted,
    }),
    buildWithdraw({
      vault: vault.address,
      srcChainKey: chain.key,
      srcAddress: fromAddress,
      dstChainKey: side.chain.key,
      outputToken: to.address,
      inputAmount: shares,
      minOutputAmount: priced.minOutput,
      recipient: toAddress,
      deadline,
    }),
  ]);
  checkIntent(
    {
      inputAmount: shares,
      minOutputAmount: priced.minOutput,
      deadline,
      srcChainKey: HUB_CHAIN_KEY,
      srcAddress: hubWallet,
      dstChainKey: side.chain.key,
      dstAddress: toAddress,
      inputToken: vault.address,
      outputToken: intentToken(side.chain.key, side.token),
      hubWallet,
      createdBySigner: false,
    },
    built,
  );
  // The checked payload is what the hub wallet runs: the message carries exactly it, and the API's own build of the
  // same message must agree with it as far as the family can tell.
  const step = await source.adapter.message(
    source,
    { kind: "withdraw", sender: fromAddress, hubWallet, payload: built.relayData.payload },
    built.tx,
  );
  const kept = await keepIntent(LEVERAGE, priced, {
    deadline,
    deadlineMinutes: input.deadlineMinutes,
    source,
    to,
    fromAddress,
    toAddress,
    recipient,
    built,
    prepared: { steps: [step] },
    mark: { operation: "withdraw", vault: vault.address },
  });
  return { ...summary, ...kept };
}
