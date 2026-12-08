/**
 * The four prepares: the guards, the SDK's call list for the action, the hub simulation of exactly that list, then
 * the steps through the checks `shared/sources` makes, and the record its track call takes. A supply or a repay is an
 * approve if needed (EVM only) and a deposit; a withdraw or a borrow is one message that moves no token from the
 * wallet. From Sonic each is one transaction on the hub itself, the wallet router running the calls: it is simulated
 * whole once built, unless an approve it pulls on isn't mined yet (the SDK simulates no hub transaction), and refused,
 * it reverts and moves nothing.
 */

import { HUB_CHAIN_KEY } from "@sodax/types";
import { EVM_ADDRESS_PATTERN, HEX_64, sameHex as same } from "../../constants.js";
import { logger } from "../logger.js";
import type { PartnerFee } from "../partnerFee.js";
import { type Recipient, checkRecipient, readRecipient } from "../shared/destination.js";
import { ActionError, SOURCE_WORDS } from "../shared/errors.js";
import type { EvmTx } from "../shared/evmTx.js";
import { hubWalletOf } from "../shared/intent/prepare.js";
import { ask, pickOr } from "../shared/recovery.js";
import { chainOptions, checkAddress, resolveChain, resolveExactly, toChain } from "../shared/resolver.js";
import { EVM_BURN_ADDRESS, addressesNeeded } from "../shared/sides.js";
import { approveBatch, approveSpender, approveSteps, approveTxs, chainIdOf, toStepTx } from "../shared/sources/evm.js";
import { pinnedSourceOf } from "../shared/sources/index.js";
import { toNonEvmStep } from "../shared/sources/nonEvm.js";
import type { Batch, EvmStep, NonEvmStep, Source, Step, StepTx } from "../shared/sources/types.js";
import { type CatalogToken, nativeToken } from "../shared/tokens.js";
import { formatUnits, parseUnits } from "../shared/units.js";
import {
  type MmDepositParams,
  approveCalldata,
  bridgeAmounts,
  buildMmDeposit,
  buildNonEvmDeposit,
  hubWalletRouter,
  mmPayload,
  nearStorageTx,
  simulateHubTx,
  simulateMmDeposit,
  simulateMmMessage,
  stellarRecipientCheckable,
  tokenAllowance,
  walletBalance,
} from "../sodax.js";
import type { ChainInfo } from "../sodaxApi.js";
import { getMoneyMarketCatalog } from "./catalog.js";
import {
  type ChainSide,
  HEALTH_FACTOR_WARN,
  checkBalance,
  checkBorrowPower,
  checkHealthFactor,
  checkPayout,
  checkReserve,
  checkSupplyRoom,
  checkWithin,
  lowersHealthFactor,
  positionAmount,
  reading,
} from "./guards.js";
import { addressChains, positionOf } from "./position.js";
import { MM_KEEP_MS, SIGN_WINDOW_MS, mmRecords } from "./records.js";
import { payoutRoom, reserveFor, tokensOf, vaultOf } from "./reserves.js";
import { mmSourceFor, payoutChains, positionChains } from "./sources.js";
import type {
  MmAction,
  MmBorrowInput,
  MmInAction,
  MmLeg,
  MmOutAction,
  MmQuote,
  MmRecord,
  MmRepayInput,
  MmReserve,
  MmSupplyInput,
  MmWithdrawInput,
} from "./types.js";

const HUB = toChain(HUB_CHAIN_KEY);

/** `amount: "max"` supplies the wallet's whole balance as read now: a token's, never the native coin's, which pays fees. */
export const prepareSupply = (input: MmSupplyInput): Promise<MmQuote> => prepareIn("supply", input);

/** `amount: "max"` withdraws everything supplied, as read now. */
export const prepareWithdraw = (input: MmWithdrawInput): Promise<MmQuote> => prepareOut("withdraw", input);

/** The connection's `partnerFee` is taken from what is paid out. */
export const prepareBorrow = (input: MmBorrowInput, partnerFee?: PartnerFee): Promise<MmQuote> =>
  prepareOut("borrow", input, partnerFee);

/** `amount: "max"` repays the debt as read now, never more: interest since leaves dust. */
export const prepareRepay = (input: MmRepayInput): Promise<MmQuote> => prepareIn("repay", input);

/**
 * A supply or a repay: the token leaves the wallet on `chain` in a deposit to the sender's hub wallet that carries the
 * call list, which supplies to or repays the position of `toAddress` on `toChain`: the sender's own by default.
 */
async function prepareIn(action: MmInAction, input: MmSupplyInput): Promise<MmQuote> {
  const { chain, token } = resolveExactly(getMoneyMarketCatalog(), input.chain, input.token, "token");
  const side = { chain, token };
  const { source, address } = senderOf(action, chain, input.address);
  const target = positionTarget(input, { chain, source, address });
  const owner = target ?? { chain, address };
  const asked = askedAmount(input.amount, token, true);
  if (asked === undefined && action === "supply" && token.isNative) throw nativeMax(side);
  await mmRecords.checkRoom();
  // A repay's debt is read before anything is asked of the chain: "max" is that debt. Read beside the reserve, and
  // awaited after it: a refusal of the reserve stands. Another position's call list runs in the sender's hub wallet,
  // where the deposit lands.
  const held =
    action === "repay"
      ? positionOf(owner.chain.key, owner.address).then(({ summary }) => ({
          position: summary,
          owns: summary.hubWallet,
        }))
      : hubWalletOf(owner.chain.key, owner.address).then(owns => ({ position: undefined, owns }));
  const sender = target && hubWalletOf(chain.key, address);
  const notHub = target && checkNotHubWallet(target.address, address);
  const owned = target && checkOwnerExists(target);
  const max = asked === undefined;
  // A supply of "max" is the wallet's balance, read before the guards that weigh the amount.
  const whole = action === "supply" && max ? checkBalance(side, address, undefined) : undefined;
  for (const read of [held, sender, notHub, owned, whole]) read?.catch(() => {});
  const reserve = await reserveOf(side);
  const { position, owns } = await held;
  const hubWallet = (await sender) ?? owns;
  await notHub;
  await owned;
  const debt = position && positionAmount(position, reserve, side, "borrowed");
  const amount = asked ?? debt ?? (await whole) ?? 0n;

  checkReserve(reserve, action, amount, side);
  // Read beside the vault's room, and awaited in the guards' order: an earlier refusal stands, and leaves this one
  // handled.
  const balance = whole ?? checkBalance(side, address, amount);
  balance.catch(() => {});
  await checkSupplyRoom(side, amount, action);
  if (debt !== undefined) checkWithin("repay", side, amount, debt);
  await balance;
  // A repay's health factor is only shown: where the pool gives no price to work it out, it is left out.
  const healthFactor =
    position && reserve.priceUsd !== null
      ? checkHealthFactor(position, reserve, side, { action: "repay", amount })
      : undefined;

  const payload = mmPayload(action, { srcChainKey: chain.key, token: token.address, amount, hubWallet: owns });
  if (!payload) throw notBuilt(action, chain);
  const deposit = { srcChainKey: chain.key, srcAddress: address, token: token.address, amount, hubWallet, payload };
  const hub = source.kind === "hub";
  // From Sonic the sender's hub wallet pulls the token itself; on a spoke its asset manager takes it.
  const spender = approveSpender(source, source.swapContract, hubWallet);
  const evm = source.adapter.family === "EVM";
  const [ran, allowance] = await Promise.all([
    // From Sonic the deposit is the hub's own transaction, simulated once built (`depositSteps`).
    hub || reading(HUB, () => simulateMmDeposit(deposit)),
    // The native coin goes with the deposit as its value, and only an EVM chain takes a token by allowance: nothing to
    // approve.
    token.isNative || !evm ? amount : reading(chain, () => tokenAllowance(chain.key, token.address, address, spender)),
  ]);
  if (!ran) throw hubRefused(action, side);
  const built = evm
    ? await depositSteps(action, source, token, deposit, { allowance, spender })
    : await nonEvmDeposit(action, source, deposit);
  // From Sonic the wallet's own transaction, once nothing is left to approve: until then its pull fails.
  if (hub && allowance >= amount) await ranOnHub(action, side, lastTx(built.steps));

  return ready(
    {
      action,
      srcChainKey: chain.key,
      srcAddress: address,
      hubWallet,
      ...(target && { position: { chainKey: target.chain.key, address: target.address, hubWallet: owns } }),
      token: token.address,
      amount,
      payload,
      reserve,
      ...(hub && { hubCalldata: lastTx(built.steps).data }),
    },
    {
      chain,
      ...(target && { position: { chain: target.chain, address: target.address, hubWallet: owns } }),
      send: legOf(side, amount),
      ...(max && { max }),
      ...(healthFactor && { healthFactor }),
      ...built,
    },
  );
}

/**
 * A withdraw or a borrow: the wallet on `chain` messages its hub wallet, which pays the token out on `toChain`. One
 * that lowers the health factor to under the warn line carries `confirm`, said to the user before signing.
 */
async function prepareOut(action: MmOutAction, input: MmBorrowInput, partnerFee?: PartnerFee): Promise<MmQuote> {
  const catalog = getMoneyMarketCatalog();
  const chain = resolveChain(catalog, input.chain);
  const { source, address } = senderOf(action, chain, input.address);
  const side = input.toChain
    ? resolveExactly(catalog, input.toChain, input.token, "token", "to")
    : resolveExactly(catalog, chain.key, input.token, "token");
  const { token } = side;
  const toType = catalog.chains[side.chain.key]?.type ?? "";
  checkPayoutChain(action, side, input.toChain ? "toChain" : "chain");
  // A recipient that can't hold the token would strand the payout, so one that can't be checked isn't paid.
  if (toType === "STELLAR" && !stellarRecipientCheckable(token.address)) {
    throw new ActionError(
      "RESTRICTED_TOKEN",
      `This server can't check that a Stellar account can receive ${token.symbol}.`,
      {
        explain: `A ${action} paid out in ${token.symbol} on Stellar isn't available here for now.`,
        details: { field: "token" },
        recovery: ask(input.toChain ? "toChain" : "token"),
      },
    );
  }
  const toAddress = recipientOf(input, { chain, source, address }, side.chain, toType);
  const asked = askedAmount(input.amount, token, action === "withdraw");
  await mmRecords.checkRoom();
  // Read together, and awaited in the guards' order: an earlier refusal stands.
  const position = positionOf(chain.key, address);
  const payout = reading(side.chain, () => payoutRoom(side.chain.key, token.address));
  const notHub = input.toAddress ? checkNotHubWallet(toAddress, address) : undefined;
  for (const read of [position, payout, notHub]) read?.catch(() => {});
  const reserve = await reserveOf(side);
  const { summary } = await position;
  const { hubWallet } = summary;
  await notHub;
  const supplied = action === "withdraw" ? positionAmount(summary, reserve, side, "supplied") : undefined;
  const amount = asked ?? supplied ?? 0n;
  const max = asked === undefined;
  const dstToken = { chainKey: side.chain.key, address: token.address };
  // What the recipient gets: a borrow pays the partner fee out of the amount, as the SDK takes a bridge's.
  const received = partnerFee ? bridgeAmounts(amount, dstToken, dstToken, partnerFee).delivered : amount;

  checkReserve(reserve, action, amount, side);
  const room = await checkPayout(side, received, payout);
  if (supplied !== undefined) checkWithin("withdraw", side, amount, supplied);
  else checkBorrowPower(summary, reserve, side, amount);
  const healthFactor = checkHealthFactor(summary, reserve, side, { action, amount });
  const register = await registerStep(
    {
      product: "moneyMarket",
      chainKey: side.chain.key,
      chainType: toType,
      chainName: side.chain.name,
      token,
      address: toAddress,
      amount: received,
    },
    source,
    address,
  );

  const payload = mmPayload(action, {
    hubWallet,
    dstChainKey: dstToken.chainKey,
    dstAddress: toAddress,
    token: token.address,
    amount,
    partnerFee,
  });
  if (!payload) throw notBuilt(action, chain);
  const hub = source.kind === "hub";
  const [ran] = await Promise.all([
    // From Sonic the message is the hub's own transaction, simulated once built.
    hub || reading(HUB, () => simulateMmMessage({ srcChainKey: chain.key, srcAddress: address, hubWallet, payload })),
    probed(source),
  ]);
  if (!ran) throw hubRefused(action, side);

  const { after } = healthFactor;
  const low = lowersHealthFactor(summary, reserve, action, after) && after < HEALTH_FACTOR_WARN;
  const step = await checked(action, chain, () =>
    source.adapter.message(source, { kind: action, sender: address, hubWallet, payload }),
  );
  if (hub) await ranOnHub(action, side, lastTx([step]));
  return ready(
    {
      action,
      srcChainKey: chain.key,
      srcAddress: address,
      hubWallet,
      token: token.address,
      amount,
      payload,
      reserve,
      dstChainKey: side.chain.key,
      dstAddress: toAddress,
      ...(hub && { hubCalldata: lastTx([step]).data }),
    },
    {
      chain,
      receive: legOf(side, received),
      ...(partnerFee && {
        partnerFee: { amount: formatUnits(amount - received, token.decimals), address: partnerFee.address },
      }),
      toAddress,
      ...(max && { max }),
      ...(room.rateLimitUnchecked && { payoutUnchecked: "rate_limit" as const }),
      healthFactor,
      ...(low && { lowHealthFactor: true as const }),
      steps: register ? [register, step] : [step],
    },
  );
}

/**
 * The recipient can hold the token (`checkRecipient`). A NEAR account with no storage for it is registered by a step
 * before the message where the user's wallet is a NEAR one, which can send it; from any other family it is refused.
 */
async function registerStep(recipient: Recipient, source: Source, sender: string): Promise<NonEvmStep | undefined> {
  if (recipient.chainType !== "NEAR" || source.adapter.family !== "NEAR") {
    await checkRecipient(recipient);
    return undefined;
  }
  if ((await readRecipient(recipient)) !== "not_ready") return undefined;
  const tx = await reading(source.chain, () => nearStorageTx(recipient.token.address, recipient.address, sender));
  return toNonEvmStep("register", "NEAR", source.chain.key, tx);
}

/**
 * The position a supply or a repay goes to when it isn't the sender's own on the chain it signs on: `toAddress`'s on
 * `toChain`, each the sender's by default. Only on a chain a withdraw starts from here: what these tools put in, they
 * can take back out. `undefined`: the sender's own.
 */
function positionTarget(
  input: MmSupplyInput,
  from: { chain: ChainInfo; source: Source; address: string },
): { chain: ChainInfo; address: string } | undefined {
  if (input.toChain === undefined && input.toAddress === undefined) return undefined;
  const catalog = getMoneyMarketCatalog();
  const chain = input.toChain ? resolveChain(catalog, input.toChain, false, "toChain") : from.chain;
  const toType = catalog.chains[chain.key]?.type ?? "";
  const reachable = positionChains();
  if (!reachable.some(({ key }) => key === chain.key)) {
    const names = reachable.map(({ name }) => name).join(", ");
    throw new ActionError("UNSUPPORTED_CHAIN", `A position on ${chain.name} can't be supplied to or repaid here yet.`, {
      explain: `These tools act only on a position they can withdraw from: one on ${names}.`,
      details: { field: "toChain", positionChains: reachable },
      recovery: pickOr("toChain", chainOptions(reachable, "toChain")),
    });
  }
  const address = recipientOf(input, from, chain, toType);
  // Its owner withdraws by signing on that chain: an address no action starts from there never could.
  pinnedSourceOf(chain.key)?.adapter.checkSender?.(address, {
    many: SOURCE_WORDS.moneyMarket.many,
    field: "toAddress",
  });
  const ownAddress = toType === "EVM" ? same(address, from.address) : address === from.address;
  return chain.key === from.chain.key && ownAddress ? undefined : { chain, address };
}

/**
 * A named NEAR account that doesn't exist yet is the first to register it's, and so would be a position named for it.
 * An implicit one (64-hex) is its key's from the start, as every other family's address is.
 */
async function checkOwnerExists({ chain, address }: { chain: ChainInfo; address: string }): Promise<void> {
  const catalog = getMoneyMarketCatalog();
  if (catalog.chains[chain.key]?.type !== "NEAR" || HEX_64.test(address)) return;
  const native = nativeToken(catalog, chain.key) ?? catalog.natives?.[chain.key];
  if (!native)
    throw new ActionError("UPSTREAM_UNAVAILABLE", `The money market token list has no native token for ${chain.name}.`);
  if ((await reading(chain, () => walletBalance(chain.key, address, native))) !== null) return;
  throw new ActionError(
    "INVALID_ADDRESS",
    `${address} isn't an account on ${chain.name} yet: whoever registers that name would own the position.`,
    { details: { field: "toAddress" }, recovery: ask("toAddress") },
  );
}

/** "max" of the native coin: the coin pays the chain's fees too, so all of it can't go. */
function nativeMax({ chain, token }: ChainSide): ActionError {
  return new ActionError(
    "INVALID_AMOUNT",
    `A supply of "max" takes a token's whole balance, and ${token.symbol} also pays ${chain.name}'s fees: name an amount that leaves some for them.`,
    {
      explain: "sodax_get_balance with for: moneyMarket reads what the wallet holds.",
      details: { field: "amount" },
      recovery: ask("amount"),
    },
  );
}

/** The amount as given, in the token's base units, before any read. `undefined`: "max", where the action has one. */
const askedAmount = (amount: string, token: { decimals: number }, hasMax: boolean) =>
  hasMax && amount.trim().toLowerCase() === "max" ? undefined : parseUnits(amount, token.decimals);

/** The source `action` starts from on the chain, and the wallet's address there, as the chain spells one. */
function senderOf(action: MmAction, chain: ChainInfo, given: string): { source: Source; address: string } {
  const source = mmSourceFor(chain, action);
  const address = checkAddress(given, chain, "address", "moneyMarket");
  source.adapter.checkSender?.(address, { many: SOURCE_WORDS.moneyMarket.many, field: "address" });
  return { source, address };
}

/**
 * The read a source makes where building its step reads nothing: a dead RPC fails here, not after the user sent. A
 * withdraw's or a borrow's alone: a supply or a repay has read the wallet's balance on that chain.
 */
function probed({ adapter, chain }: Source): Promise<unknown> | undefined {
  const { probe } = adapter;
  return probe && reading(chain, () => probe(chain.key));
}

/**
 * Who a payout or a position belongs to, never one that burns it: the address given for its chain, else the wallet's
 * own where that is an address there too (the chain it signs on, or one EVM chain from another). Any other pair needs
 * it given.
 */
function recipientOf(
  input: Pick<MmBorrowInput, "toAddress">,
  from: { chain: ChainInfo; source: Source; address: string },
  to: ChainInfo,
  toType: string,
): string {
  const own = to.key === from.chain.key || (toType === "EVM" && from.source.adapter.family === "EVM");
  if (!input.toAddress && !own) throw addressesNeeded(["toAddress"], from.chain, to, "moneyMarket");
  const toAddress = input.toAddress ? checkAddress(input.toAddress, to, "toAddress", "moneyMarket") : from.address;
  if (toType === "EVM" && same(toAddress, EVM_BURN_ADDRESS)) {
    const field = input.toAddress ? "toAddress" : "address";
    // A payout to it, or a position named for it: nobody signs for it, so nothing comes back.
    throw new ActionError(
      "INVALID_ADDRESS",
      `That is the burn address on ${to.name}: nothing sent or credited to it comes back.`,
      {
        details: { field },
        recovery: ask(field),
      },
    );
  }
  return toAddress;
}

/**
 * Results show the signer's SODAX accounts (hub wallets) beside its address, one per chain it is an address on, and no
 * key signs for any: a payout to one, or a position named for one, is never taken back out here.
 */
async function checkNotHubWallet(toAddress: string, signer: string): Promise<void> {
  // A hub wallet is an EVM address: no other spelling is one.
  if (!EVM_ADDRESS_PATTERN.test(toAddress)) return;
  const wallets = await Promise.all(addressChains(signer).map(({ key }) => hubWalletOf(key, signer)));
  if (!wallets.some(wallet => same(wallet, toAddress))) return;
  throw new ActionError("INVALID_ADDRESS", "That is the signing wallet's SODAX account (hub wallet), not a wallet.", {
    explain:
      "No key signs for it, so what goes to it can't be taken back out with these tools: name the user's own wallet.",
    details: { field: "toAddress" },
    recovery: ask("toAddress"),
  });
}

/** A payout goes only to a spoke a source is pinned for, where the vault's share can be read: the refusal names those. */
function checkPayoutChain(action: MmOutAction, { chain, token }: ChainSide, field: string): void {
  if (payoutChains().includes(chain.key)) return;
  // Only where the reserve has a token: one picked elsewhere wouldn't resolve.
  const vault = vaultOf(chain.key, token.address);
  const payouts = payoutChains().filter(key => !vault || tokensOf(vault, key).length > 0);
  const names = payouts.map(key => toChain(key).name).join(", ");
  throw new ActionError("UNSUPPORTED_CHAIN", `A ${action} can't be paid out to ${chain.name} here yet.`, {
    explain: `${token.symbol} from a ${action} can be paid out to one of ${names}, where the money market lists it.`,
    details: { field, payoutChains: payouts.map(toChain) },
    // A payout chain is always `toChain`: `chain` is where the position is, which a pick must not change.
    recovery: pickOr("toChain", chainOptions(payouts.map(toChain), "toChain")),
  });
}

/** The reserve the chain's token maps to. */
const reserveOf = ({ chain, token }: ChainSide): Promise<MmReserve> =>
  reading(HUB, () => reserveFor(chain.key, token.address));

/** The SDK built no call list or step to hand out for what the guards passed: the same call fails the same way. */
function notBuilt(action: MmAction, chain: ChainInfo): ActionError {
  logger.error({ "chain.key": chain.key, action }, "The SDK built no money market action for a listed token");
  return new ActionError("INTERNAL", `Couldn't build the ${action} here.`, { retryable: false });
}

/**
 * The hub's simulation said no after every guard passed. It never says why, so no reason is guessed: logged, since
 * a guard that should have caught it is missing.
 */
function hubRefused(action: MmAction, { chain, token }: ChainSide): ActionError {
  logger.warn(
    { "chain.key": chain.key, "token.address": token.address, action },
    "The hub simulation refused a money market action the guards passed",
  );
  return new ActionError("MONEY_MARKET_REJECTED", `The SODAX hub refused this ${action} when it was simulated.`, {
    explain: "The simulation gives no reason, and none of the checks made before it found one.",
    details: { reason: "hub_refused" },
  });
}

/**
 * A supply's or a repay's steps: an approve of exactly the amount to `spender` when the allowance is short (after a
 * reset to zero when it isn't zero), then the SDK's deposit, carrying value only for the native coin. On a spoke the
 * spender is the chain's pinned asset manager, which the deposit must call; from Sonic it is the sender's hub wallet,
 * which the wallet router has pull the token (`approveSpender`).
 */
async function depositSteps(
  kind: MmInAction,
  source: Source,
  token: CatalogToken,
  deposit: MmDepositParams,
  { allowance, spender }: { allowance: bigint; spender: string },
): Promise<{ steps: Step[]; batch?: Batch }> {
  const { srcAddress: from, amount } = deposit;
  const tx = await buildMmDeposit(deposit);
  // From Sonic the deposit goes to the wallet router, which has the spender pull the token; on a spoke to the spender.
  const target = source.kind === "hub" ? hubWalletRouter() : spender;
  if (!tx || !same(tx.to, target) || (token.isNative ? tx.value === 0n : tx.value !== 0n)) {
    throw notBuilt(kind, source.chain);
  }
  const sent = { from, to: tx.to, value: tx.value.toString(), data: tx.data };
  const approveOf = (value: bigint) => ({
    from,
    to: token.address,
    value: "0",
    data: approveCalldata(token.address, spender, value),
  });
  // A token like USDT reverts an approve over a non-zero allowance, and nothing here says which tokens do: an
  // allowance that is short but not zero is reset first, for any token.
  const approvals =
    allowance >= amount
      ? []
      : approveTxs({ tx: approveOf(amount), ...(allowance > 0n && { resetTx: approveOf(0n) }) }, amount);
  const chainId = chainIdOf(source);
  const steps: EvmStep[] = [
    ...approveSteps(approvals, chainId, { symbol: token.symbol, decimals: token.decimals, spender }),
    { kind, chainId, tx: toStepTx(sent, chainId) },
  ];
  return { steps, ...(approvals.length > 0 && { batch: approveBatch(chainId, from, kind) }) };
}

/**
 * A supply's or a repay's step from a non-EVM spoke: the SDK's deposit of the amount to the hub wallet, carrying the
 * call list, through its family's check and made ready for its wallet. No approve: no asset manager there takes a
 * token by allowance.
 */
async function nonEvmDeposit(kind: MmInAction, source: Source, deposit: MmDepositParams): Promise<{ steps: Step[] }> {
  const { adapter, chain } = source;
  const { depositStep } = adapter;
  if (!depositStep) throw notBuilt(kind, chain);
  const { hubWallet: to, ...sent } = deposit;
  // The SDK reads the chain to build it (account, blockhash, coins, fees), and a wallet it can't build for fails the
  // same way as an outage.
  const raw = await buildNonEvmDeposit({ ...sent, to }).catch(() => {
    throw new ActionError("CHAIN_UNAVAILABLE", `Couldn't prepare the ${kind} on ${chain.name} right now.`, {
      explain: "The wallet must hold the amount plus fees and have sent a transaction before.",
      details: { retryAfterSec: 60 },
    });
  });
  return { steps: [await checked(kind, chain, () => depositStep(source, raw, undefined, kind))] };
}

/**
 * From Sonic: the hub's `eth_call` of the transaction the wallet sends, from its sender (`simulateHubTx`). A no is the
 * refusal a spoke's simulation gives.
 */
async function ranOnHub(action: MmAction, side: ChainSide, { from, to, value, data }: StepTx | EvmTx) {
  const ran = await reading(HUB, () => simulateHubTx({ from, to, value: BigInt(value), data }));
  if (!ran) throw hubRefused(action, side);
}

/** The EVM transaction of the last step: what the hub runs, from Sonic. */
function lastTx(steps: Step[]): StepTx {
  const step = steps.at(-1);
  if (!step || "chainType" in step) throw new Error("no EVM step to send from the hub");
  return step.tx;
}

/** A step its family refuses, as calling another program than it must, is no step to hand out: `notBuilt`. */
async function checked<T>(action: MmAction, chain: ChainInfo, build: () => T | Promise<T>): Promise<T> {
  try {
    return await build();
  } catch (error) {
    const mismatch =
      error instanceof ActionError && (error.code === "SWAP_MISMATCH" || error.code === "BRIDGE_MISMATCH");
    throw mismatch ? notBuilt(action, chain) : error;
  }
}

const legOf = ({ chain, token }: ChainSide, amount: bigint): MmLeg => ({
  chain,
  symbol: token.symbol,
  address: token.address,
  amount: formatUnits(amount, token.decimals),
});

/** Keeps what the track call takes, then the result: the build is offered for signing from now. */
async function ready(
  built: Pick<
    MmRecord,
    | "action"
    | "srcChainKey"
    | "srcAddress"
    | "hubWallet"
    | "position"
    | "token"
    | "dstChainKey"
    | "dstAddress"
    | "hubCalldata"
  > & {
    amount: bigint;
    payload: string;
    reserve: MmReserve;
  },
  shown: Omit<
    MmQuote,
    "status" | "action" | "actionId" | "expiresAt" | "expiresInSec" | "address" | "hubWallet" | "reserve"
  >,
): Promise<MmQuote> {
  const { amount, payload, reserve, ...record } = built;
  const prepared = Date.now();
  const sendBy = prepared + SIGN_WINDOW_MS;
  const kept = await mmRecords.put(
    {
      ...record,
      reserve: reserve.vault,
      amount: amount.toString(),
      relayData: { address: record.hubWallet, payload },
    },
    prepared + MM_KEEP_MS,
  );
  return {
    status: "ready",
    action: record.action,
    actionId: kept.id,
    expiresAt: new Date(sendBy).toISOString(),
    expiresInSec: Math.round((sendBy - Date.now()) / 1000),
    address: record.srcAddress,
    hubWallet: record.hubWallet,
    reserve: { vault: reserve.vault, symbol: reserve.symbol },
    ...shown,
  };
}
