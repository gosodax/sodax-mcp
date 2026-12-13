/**
 * The four prepares: the guards, the SDK's call list for the action, the hub simulation of exactly that list, then
 * the steps through the checks `shared/sources` makes, and the record its track call takes. A supply or a repay is an
 * approve if needed (EVM only) and a deposit; a withdraw or a borrow is one message that moves no token from the
 * wallet. From Sonic each is one transaction on the hub itself, the wallet router running the calls: it is simulated
 * whole once built, after any approve it pulls on (the SDK simulates no hub transaction), and refused, it reverts and
 * moves nothing.
 */

import { HUB_CHAIN_KEY } from "@sodax/types";
import { sameHex as same } from "../../constants.js";
import { logger } from "../logger.js";
import type { PartnerFee } from "../partnerFee.js";
import { alertOperator } from "../shared/alerts.js";
import { chainRead, logRelayData } from "../shared/chain.js";
import { type Recipient, checkAccountExists, checkRecipient, readRecipient } from "../shared/destination.js";
import { ActionError } from "../shared/errors.js";
import { hubWalletOf } from "../shared/intent/prepare.js";
import { ask, pickOr } from "../shared/recovery.js";
import { chainOptions, checkAddress, resolveChain, resolveExactly, toChain } from "../shared/resolver.js";
import { addressesNeeded, checkNotBurnAddress, checkNotHubWallet, checkSenderAddress } from "../shared/sides.js";
import { approveSpender, approveTxs, withApproves } from "../shared/sources/evm.js";
import { pinnedSourceOf } from "../shared/sources/index.js";
import { builtDeposit, toNonEvmStep } from "../shared/sources/nonEvm.js";
import type { Batch, NonEvmStep, Source, Step } from "../shared/sources/types.js";
import type { CatalogToken } from "../shared/tokens.js";
import { formatUnits, parseUnits } from "../shared/units.js";
import {
  type MmDepositParams,
  approveCalldata,
  bridgeAmounts,
  buildMmDeposit,
  hubWalletRouter,
  mmInPayload,
  mmOutPayload,
  mmPoolAmount,
  mmPoolReserve,
  nearStorageTx,
  simulateHubTxs,
  simulateMmDeposit,
  simulateMmMessage,
  stellarRecipientCheckable,
  tokenAllowance,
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
  withinAll,
} from "./guards.js";
import { addressChains, positionOf } from "./position.js";
import { MM_KEEP_MS, mmRecords } from "./records.js";
import { payoutRoom, reserveFor, tokensOf, vaultOf } from "./reserves.js";
import { isMmChain, mmChains, mmSourceFor } from "./sources.js";
import type {
  HealthFactors,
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
  const read = await readIn(action, input);
  const healthFactor = await checkIn(action, read);
  return buildIn(action, read, healthFactor);
}

type InRead = Awaited<ReturnType<typeof readIn>>;

async function readIn(action: MmInAction, input: MmSupplyInput) {
  const { chain, token } = resolveExactly(getMoneyMarketCatalog(), input.chain, input.token, "token");
  const side = { chain, token };
  const { source, address } = senderOf(action, chain, input.address);
  const target = positionTarget(input, { chain, source, address });
  const asked = askedAmount(input.amount, token, true);
  if (asked === undefined && action === "supply" && token.isNative) throw nativeMax(side);
  await mmRecords.checkRoom();
  // A repay's debt is read before anything is asked of the chain: "max" is that debt. Read beside the reserve, and
  // awaited after it: a refusal of the reserve stands.
  const held = heldBy(action, target ?? { chain, address });
  const { sender, notHub, owned } = targetReads(target, chain, address);
  const max = asked === undefined;
  // A supply of "max" is the wallet's balance, read before the guards that weigh the amount.
  const whole = action === "supply" && max ? checkBalance(side, address, undefined) : undefined;
  for (const read of [held, sender, notHub, owned, whole]) read?.catch(() => {});
  const reserve = await reserveOf(side);
  const { position, ownerHubWallet } = await held;
  const hubWallet = (await sender) ?? ownerHubWallet;
  await notHub;
  await owned;
  const debt = position && positionAmount(position, reserve, side, "borrowed");
  const amount = asked ?? debt ?? (await whole) ?? 0n;
  return { side, source, address, target, max, whole, reserve, position, ownerHubWallet, hubWallet, debt, amount };
}

async function checkIn(action: MmInAction, { side, address, whole, reserve, position, debt, amount }: InRead) {
  // Read beside the vault's room; `withinAll` awaits it, so a rejection is always handled.
  const balance = whole ?? checkBalance(side, address, amount);
  balance.catch(() => {});
  await withinAll([
    () => checkReserve(reserve, action, amount, side),
    () => debt !== undefined && checkWithin("repay", side, amount, debt),
    () => checkSupplyRoom(side, amount, action),
    () => balance,
  ]);
  // A repay's health factor is only shown: where the pool gives no price to work it out, it is left out.
  return position && reserve.priceUsd !== null
    ? checkHealthFactor(position, reserve, side, { action: "repay", amount })
    : undefined;
}

async function buildIn(action: MmInAction, read: InRead, healthFactor: HealthFactors | undefined): Promise<MmQuote> {
  const { side, source, address, target, max, reserve, ownerHubWallet, hubWallet, amount } = read;
  const { chain, token } = side;
  const payload = mmInPayload(action, {
    srcChainKey: chain.key,
    token: token.address,
    amount,
    hubWallet: ownerHubWallet,
  });
  if (!payload) throw notBuilt(action, chain);
  const deposit = { srcChainKey: chain.key, srcAddress: address, token: token.address, amount, hubWallet, payload };
  const path = hubPathOf(source, action, side);
  // From Sonic the sender's hub wallet pulls the token itself; on a spoke its asset manager takes it.
  const spender = approveSpender(source, source.swapContract, hubWallet);
  const evm = source.adapter.family === "EVM";
  const [ran, allowance] = await Promise.all([
    path.simulate(() => simulateMmDeposit(deposit)),
    // The native coin goes with the deposit as its value, and only an EVM chain takes a token by allowance: nothing to
    // approve.
    token.isNative || !evm
      ? amount
      : chainRead(chain, () => tokenAllowance(chain.key, token.address, address, spender)),
  ]);
  if (!ran) throw hubRefused(action, side);
  const built = evm
    ? await depositSteps(action, source, token, deposit, { allowance, spender, to: path.depositTo(spender) })
    : await nonEvmDeposit(action, source, deposit);
  const onHub = await path.built(built.steps);

  return ready(
    source,
    {
      action,
      srcChainKey: chain.key,
      srcAddress: address,
      hubWallet,
      ...(target && { position: { chainKey: target.chain.key, address: target.address, hubWallet: ownerHubWallet } }),
      token: token.address,
      payload,
      reserve,
      amount,
      ...onHub,
    },
    {
      chain,
      ...(target && { position: { chain: target.chain, address: target.address, hubWallet: ownerHubWallet } }),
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
  const read = await readOut(action, input, partnerFee);
  return buildOut(action, read, await checkOut(action, read));
}

type OutRead = Awaited<ReturnType<typeof readOut>>;

async function readOut(action: MmOutAction, input: MmBorrowInput, partnerFee: PartnerFee | undefined) {
  const catalog = getMoneyMarketCatalog();
  const chain = resolveChain(catalog, input.chain);
  const { source, address } = senderOf(action, chain, input.address);
  const side = input.toChain
    ? resolveExactly(catalog, input.toChain, input.token, "token", "to")
    : resolveExactly(catalog, chain.key, input.token, "token");
  const { token } = side;
  const toType = catalog.chains[side.chain.key]?.type ?? "";
  const field = input.toChain ? "toChain" : "chain";
  checkPayoutChain(action, side, field);
  checkStellarPayout(action, token, toType, field);
  const toAddress = recipientOf(input, { chain, source, address }, side.chain, toType);
  const asked = askedAmount(input.amount, token, action === "withdraw");
  await mmRecords.checkRoom();
  // Read together, awaited in turn: a read that fails is thrown, even after a refusal as too large (`withinAll`).
  const position = positionOf(chain.key, address);
  const payout = payoutRoom(side.chain.key, token.address);
  const notHub = input.toAddress ? notHubWallet(toAddress, address) : undefined;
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
  return {
    chain,
    source,
    address,
    side,
    toType,
    toAddress,
    max,
    reserve,
    summary,
    hubWallet,
    payout,
    supplied,
    amount,
    dstToken,
    received,
    partnerFee,
  };
}

async function checkOut(action: MmOutAction, read: OutRead) {
  const { source, address, side, toType, toAddress, reserve, summary, payout, supplied, amount, dstToken } = read;
  const { received, partnerFee } = read;
  const amountFor = partnerFee
    ? (paidOut: bigint) => beforeFee(paidOut, gross => bridgeAmounts(gross, dstToken, dstToken, partnerFee).delivered)
    : undefined;
  const [, room, , healthFactor] = await withinAll([
    () => checkReserve(reserve, action, amount, side),
    () => checkPayout(side, received, payout, amountFor),
    () =>
      supplied !== undefined
        ? checkWithin("withdraw", side, amount, supplied)
        : checkBorrowPower(summary, reserve, side, amount),
    () => checkHealthFactor(summary, reserve, side, { action, amount }),
  ]);
  const register = await registerStep(
    {
      product: "moneyMarket",
      chainKey: side.chain.key,
      chainType: toType,
      chainName: side.chain.name,
      token: side.token,
      address: toAddress,
      amount: received,
    },
    source,
    address,
  );
  return { room, healthFactor, register };
}

async function buildOut(
  action: MmOutAction,
  read: OutRead,
  { room, healthFactor, register }: Awaited<ReturnType<typeof checkOut>>,
): Promise<MmQuote> {
  const { chain, source, address, side, toAddress, max, reserve, summary, hubWallet, amount, dstToken } = read;
  const { received, partnerFee } = read;
  const { token } = side;
  const payload = mmOutPayload(action, {
    hubWallet,
    dstChainKey: dstToken.chainKey,
    dstAddress: toAddress,
    token: token.address,
    amount,
    partnerFee,
  });
  if (!payload) throw notBuilt(action, chain);
  const path = hubPathOf(source, action, side);
  const [ran] = await Promise.all([
    path.simulate(() => simulateMmMessage({ srcChainKey: chain.key, srcAddress: address, hubWallet, payload })),
    probed(source),
  ]);
  if (!ran) throw hubRefused(action, side);

  const { after } = healthFactor;
  const low = lowersHealthFactor(summary, reserve, action, after) && after < HEALTH_FACTOR_WARN;
  const step = await checked(action, chain, () =>
    source.adapter.message(source, { kind: action, sender: address, hubWallet, payload }),
  );
  const onHub = await path.built([step]);
  return ready(
    source,
    {
      action,
      srcChainKey: chain.key,
      srcAddress: address,
      hubWallet,
      token: token.address,
      payload,
      reserve,
      amount,
      dstChainKey: side.chain.key,
      ...onHub,
    },
    {
      chain,
      receive: legOf(side, received),
      // Owed by the position the borrow draws on: the signer's, on the chain it signs on, not by the payout token.
      ...(action === "borrow" && {
        debt: { chain, symbol: token.symbol, amount: formatUnits(amount, token.decimals) },
      }),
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
 * What a supply or a repay reads of the position it goes to: a repay's debt, else the owner's hub wallet. Another
 * position's call list runs in the sender's hub wallet, where the deposit lands.
 */
function heldBy(action: MmInAction, owner: { chain: ChainInfo; address: string }) {
  if (action === "repay") {
    return positionOf(owner.chain.key, owner.address).then(({ summary }) => ({
      position: summary,
      ownerHubWallet: summary.hubWallet,
    }));
  }
  return hubWalletOf(owner.chain.key, owner.address).then(ownerHubWallet => ({ position: undefined, ownerHubWallet }));
}

/** Another position's reads: the sender's hub wallet, that the owner isn't one of its hub wallets, and its account. */
function targetReads(target: ReturnType<typeof positionTarget>, chain: ChainInfo, address: string) {
  if (!target) return {};
  return {
    sender: hubWalletOf(chain.key, address),
    notHub: notHubWallet(target.address, address),
    owned: checkAccountExists({
      chainKey: target.chain.key,
      chainType: target.type,
      chainName: target.chain.name,
      address: target.address,
    }),
  };
}

/** A recipient that can't hold the token would strand the payout, so one that can't be checked isn't paid. */
function checkStellarPayout(
  action: MmOutAction,
  token: CatalogToken,
  toType: string,
  field: "toChain" | "chain",
): void {
  if (toType !== "STELLAR" || stellarRecipientCheckable(token.address)) return;
  throw new ActionError(
    "RESTRICTED_TOKEN",
    `This server can't check that a Stellar account can receive ${token.symbol}.`,
    {
      explain: `A ${action} paid out in ${token.symbol} on Stellar isn't available here for now.`,
      details: { field: "token" },
      recovery: ask(field === "toChain" ? "toChain" : "token"),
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
  const tx = await chainRead(source.chain, () => nearStorageTx(recipient.token.address, recipient.address, sender));
  return toNonEvmStep("register", "NEAR", source.chain.key, tx);
}

/**
 * The position a supply or a repay goes to when it isn't the sender's own on the chain it signs on: `toAddress`'s on
 * `toChain`, each the sender's by default, with that chain's type. Only on a chain a withdraw starts from here: what
 * these tools put in, they can take back out. `undefined`: the sender's own.
 */
function positionTarget(
  input: MmSupplyInput,
  from: { chain: ChainInfo; source: Source; address: string },
): { chain: ChainInfo; address: string; type: string } | undefined {
  if (input.toChain === undefined && input.toAddress === undefined) return undefined;
  const catalog = getMoneyMarketCatalog();
  const chain = input.toChain ? resolveChain(catalog, input.toChain, false, "toChain") : from.chain;
  const toType = catalog.chains[chain.key]?.type ?? "";
  if (!isMmChain(chain.key)) {
    const reachable = mmChains();
    const names = reachable.map(({ name }) => name).join(", ");
    throw new ActionError("UNSUPPORTED_CHAIN", `A position on ${chain.name} can't be supplied to or repaid here yet.`, {
      explain: `These tools act only on a position they can withdraw from: one on ${names}.`,
      details: { field: "toChain", positionChains: reachable },
      recovery: pickOr("toChain", chainOptions(reachable, "toChain")),
    });
  }
  const address = recipientOf(input, from, chain, toType);
  // Its owner withdraws by signing on that chain: an address no action starts from there never could.
  pinnedSourceOf(chain.key)?.adapter.checkSender?.(address, "moneyMarket", "toAddress");
  const ownAddress = toType === "EVM" ? same(address, from.address) : address === from.address;
  return chain.key === from.chain.key && ownAddress ? undefined : { chain, address, type: toType };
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
function askedAmount(amount: string, token: { decimals: number }, hasMax: boolean): bigint | undefined {
  if (amount.trim().toLowerCase() !== "max") return parseUnits(amount, token.decimals);
  if (hasMax) return undefined;
  throw new ActionError(
    "INVALID_AMOUNT",
    'A borrow takes an amount, not "max": sodax_mm_position gives the most each reserve can be borrowed (maxBorrow).',
    { details: { field: "amount" }, recovery: ask("amount") },
  );
}

/** The source `action` starts from on the chain, and the wallet's address there, as the chain spells one. */
function senderOf(action: MmAction, chain: ChainInfo, given: string): { source: Source; address: string } {
  const source = mmSourceFor(chain, action);
  return { source, address: checkSenderAddress(given, chain, source, "moneyMarket", "address") };
}

/**
 * The read a source makes where building its step reads nothing: a dead RPC fails here, not after the user sent. A
 * withdraw's or a borrow's alone: a supply or a repay has read the wallet's balance on that chain.
 */
function probed({ adapter, chain }: Source): Promise<unknown> | undefined {
  const { probe } = adapter;
  return probe && chainRead(chain, () => probe(chain.key));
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
  checkNotBurnAddress(toAddress, to, toType, input.toAddress ? "toAddress" : "address");
  return toAddress;
}

/** Results show the signer's hub wallets beside its address, one per chain it is an address on. */
const notHubWallet = (toAddress: string, signer: string) =>
  checkNotHubWallet(
    toAddress,
    () => Promise.all(addressChains(signer).map(({ key }) => hubWalletOf(key, signer))),
    "toAddress",
  );

/** A payout goes only to a spoke a source is pinned for, where the vault's share can be read: the refusal names those. */
function checkPayoutChain(action: MmOutAction, { chain, token }: ChainSide, field: string): void {
  if (isMmChain(chain.key)) return;
  const chains = mmChains();
  // Only where the reserve has a token: one picked elsewhere wouldn't resolve.
  const vault = vaultOf(chain.key, token.address);
  const payouts = chains.filter(({ key }) => !vault || tokensOf(vault, key).length > 0);
  const names = payouts.map(({ name }) => name).join(", ");
  throw new ActionError("UNSUPPORTED_CHAIN", `A ${action} can't be paid out to ${chain.name} here yet.`, {
    explain: `${token.symbol} from a ${action} can be paid out to one of ${names}, where the money market lists it.`,
    details: { field, payoutChains: payouts },
    // A payout chain is always `toChain`: `chain` is where the position is, which a pick must not change.
    recovery: pickOr("toChain", chainOptions(payouts, "toChain")),
  });
}

/** The largest amount whose payout after the partner fee is at most `paidOut`: the payout only grows with the amount. */
export function beforeFee(paidOut: bigint, payoutOf: (amount: bigint) => bigint): bigint {
  let [lo, hi] = [paidOut, paidOut * 2n + 1n];
  while (payoutOf(hi) <= paidOut) hi *= 2n;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (payoutOf(mid) <= paidOut) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** The reserve the chain's token maps to. */
const reserveOf = ({ chain, token }: ChainSide): Promise<MmReserve> =>
  chainRead(HUB, () => reserveFor(chain.key, token.address));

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

/** A Sonic action with an approve this server's RPC can't simulate: the operator's to fix, so alerted. */
export function simulationUnserved(action: MmAction): ActionError {
  const code = "UPSTREAM_UNAVAILABLE";
  void alertOperator("moneyMarket_error", {
    tool: `sodax_mm_${action}_prepare`,
    code,
    reason: "the hub RPC doesn't serve eth_simulateV1",
    chainKey: HUB.key,
  });
  return new ActionError(
    code,
    `This server can't check a ${action} from ${HUB.name} that needs an approve first: its ${HUB.name} RPC doesn't serve eth_simulateV1.`,
    {
      explain:
        "Its operator has to point it at an RPC that does; calling again with the same arguments doesn't change it.",
      retryable: false,
    },
  );
}

/**
 * A supply's or a repay's steps: an approve of exactly the amount to `spender` when the allowance is short (after a
 * reset to zero when it isn't zero), then the SDK's deposit, carrying value only for the native coin. On a spoke the
 * spender is the chain's pinned asset manager, which the deposit must call (`to`); from Sonic it is the sender's hub
 * wallet, which the wallet router the deposit calls has pull the token (`approveSpender`).
 */
async function depositSteps(
  kind: MmInAction,
  source: Source,
  token: CatalogToken,
  deposit: MmDepositParams,
  { allowance, spender, to }: { allowance: bigint; spender: string; to: string },
): Promise<{ steps: Step[]; batch?: Batch }> {
  const { srcAddress: from, amount } = deposit;
  const tx = await buildMmDeposit(deposit);
  if (!tx || !same(tx.to, to) || (token.isNative ? tx.value === 0n : tx.value !== 0n)) {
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
  return withApproves(source, approvals, {
    kind,
    tx: sent,
    from,
    token: { symbol: token.symbol, decimals: token.decimals, spender },
  });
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
  const raw = await builtDeposit(kind, chain, { ...sent, to });
  return { steps: [await checked(kind, chain, () => depositStep(source, raw, undefined, kind))] };
}

/**
 * What differs from Sonic, the hub itself, chosen once by the source. The SDK simulates a spoke's action from its
 * payload, beside the reads; from Sonic the built transaction is run with an `eth_call` and its calldata recorded.
 */
interface HubPath {
  /** Before the build: whether the hub would do it (from Sonic, checked once built). */
  simulate(sdk: () => Promise<boolean>): Promise<boolean> | true;
  /** What the deposit must call: the asset manager (the spender) on a spoke, the wallet router from Sonic. */
  depositTo(spender: string): string;
  /** After the build: refused if the hub wouldn't run the steps in order (from Sonic, its approves included). */
  built(steps: Step[]): Promise<{ hubCalldata?: string }>;
}

const SPOKE_PATH: HubPath = {
  simulate: sdk => chainRead(HUB, sdk),
  depositTo: spender => spender,
  built: async () => ({}),
};

function hubPathOf(source: Source, action: MmAction, side: ChainSide): HubPath {
  if (source.kind !== "hub") return SPOKE_PATH;
  return {
    simulate: () => true,
    depositTo: () => hubWalletRouter(),
    async built(steps) {
      const txs = steps.map(step => {
        if ("chainType" in step) throw new Error("no EVM step to send from the hub");
        return step.tx;
      });
      const last = txs.at(-1);
      if (!last) throw new Error("no EVM step to send from the hub");
      const calls = txs.map(({ to, value, data }) => ({ to, value: BigInt(value), data }));
      const ran = await chainRead(HUB, () => simulateHubTxs(last.from, calls));
      // Checked or refused, never sent unchecked: a server whose Sonic RPC can't run the approve with it says so.
      if (ran === undefined) throw simulationUnserved(action);
      if (!ran) throw hubRefused(action, side);
      return { hubCalldata: last.data };
    },
  };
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
  source: Source,
  built: Pick<
    MmRecord,
    "action" | "srcChainKey" | "srcAddress" | "hubWallet" | "position" | "token" | "dstChainKey" | "hubCalldata"
  > & {
    payload: string;
    reserve: MmReserve;
    /** What the call list hands the pool, in the chain token's base units: a borrow's is before its partner fee. */
    amount: bigint;
  },
  shown: Omit<
    MmQuote,
    "status" | "action" | "actionId" | "expiresAt" | "expiresInSec" | "address" | "hubWallet" | "reserve"
  >,
): Promise<MmQuote> {
  const { payload, reserve, amount, ...record } = built;
  const token = { chainKey: record.dstChainKey ?? record.srcChainKey, address: record.token };
  const relayData = { address: record.hubWallet, payload };
  const { id, ...expiry } = await mmRecords.putForSigning(
    {
      ...record,
      poolReserve: mmPoolReserve(record.action, token),
      poolAmount: mmPoolAmount(token, amount).toString(),
      relayData,
    },
    MM_KEEP_MS,
  );
  logRelayData(source, { "chain.key": source.chain.key, "action.id": id }, relayData);
  return {
    status: "ready",
    action: record.action,
    actionId: id,
    ...expiry,
    address: record.srcAddress,
    hubWallet: record.hubWallet,
    reserve: { vault: reserve.vault, symbol: reserve.symbol },
    ...shown,
  };
}
