/**
 * The four prepares: the guards, the SDK's call list for the action, the hub simulation of exactly that list, then
 * the steps through the checks `shared/sources` makes, and the record its track call takes. A supply or a repay is an
 * approve if needed (EVM only) and a deposit; a withdraw or a borrow is one message that moves no token from the
 * wallet.
 */

import { HUB_CHAIN_KEY } from "@sodax/types";
import { sameHex as same } from "../../constants.js";
import { logger } from "../logger.js";
import type { PartnerFee } from "../partnerFee.js";
import { type Recipient, checkRecipient, readRecipient } from "../shared/destination.js";
import { ActionError, SOURCE_WORDS } from "../shared/errors.js";
import { hubWalletOf } from "../shared/intent/prepare.js";
import { ask, pickOr } from "../shared/recovery.js";
import { chainOptions, checkAddress, resolveChain, resolveExactly, toChain } from "../shared/resolver.js";
import { EVM_BURN_ADDRESS, addressesNeeded } from "../shared/sides.js";
import { approveBatch, approveSteps, approveTxs, chainIdOf, toStepTx } from "../shared/sources/evm.js";
import { toNonEvmStep } from "../shared/sources/nonEvm.js";
import type { Batch, EvmStep, NonEvmStep, Source, Step } from "../shared/sources/types.js";
import type { CatalogToken } from "../shared/tokens.js";
import { formatUnits, parseUnits } from "../shared/units.js";
import {
  type MmDepositParams,
  approveCalldata,
  bridgeAmounts,
  buildMmDeposit,
  buildNonEvmDeposit,
  mmPayload,
  nearStorageTx,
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
  reading,
} from "./guards.js";
import { positionOf } from "./position.js";
import { MM_KEEP_MS, SIGN_WINDOW_MS, mmRecords } from "./records.js";
import { payoutRoom, reserveFor, tokensOf, vaultOf } from "./reserves.js";
import { mmSourceFor, payoutChains } from "./sources.js";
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

export const prepareSupply = (input: MmSupplyInput): Promise<MmQuote> => prepareIn("supply", input);

/** `amount: "max"` withdraws everything supplied, as read now. */
export const prepareWithdraw = (input: MmWithdrawInput): Promise<MmQuote> => prepareOut("withdraw", input);

/** The connection's `partnerFee` is taken from what is paid out. */
export const prepareBorrow = (input: MmBorrowInput, partnerFee?: PartnerFee): Promise<MmQuote> =>
  prepareOut("borrow", input, partnerFee);

/** `amount: "max"` repays the debt as read now, never more: interest since leaves dust. */
export const prepareRepay = (input: MmRepayInput): Promise<MmQuote> => prepareIn("repay", input);

/** A supply or a repay: the token leaves the wallet on `chain` in a deposit that carries the call list. */
async function prepareIn(action: MmInAction, input: MmSupplyInput): Promise<MmQuote> {
  const { chain, token } = resolveExactly(getMoneyMarketCatalog(), input.chain, input.token, "token");
  const side = { chain, token };
  const { source, address } = senderOf(action, chain, input.address);
  const asked = askedAmount(input.amount, token, action === "repay");
  await mmRecords.checkRoom();
  // A repay's debt is read before anything is asked of the chain: "max" is that debt. Read beside the reserve, and
  // awaited after it: a refusal of the reserve stands.
  const owner =
    action === "repay"
      ? positionOf(chain.key, address).then(({ summary }) => ({ position: summary, hubWallet: summary.hubWallet }))
      : hubWalletOf(chain.key, address).then(hubWallet => ({ position: undefined, hubWallet }));
  owner.catch(() => {});
  const reserve = await reserveOf(side);
  const { position, hubWallet } = await owner;
  const debt = position && positionAmount(position, reserve, side, "borrowed");
  const amount = asked ?? debt ?? 0n;
  const max = asked === undefined;

  checkReserve(reserve, action, amount, side);
  // Read beside the vault's room, and awaited in the guards' order: an earlier refusal stands, and leaves this one
  // handled.
  const balance = checkBalance(side, address, amount);
  balance.catch(() => {});
  await checkSupplyRoom(side, amount, action);
  if (debt !== undefined) checkWithin("repay", side, amount, debt);
  await balance;
  // A repay's health factor is only shown: where the pool gives no price to work it out, it is left out.
  const healthFactor =
    position && reserve.priceUsd !== null
      ? checkHealthFactor(position, reserve, side, { action: "repay", amount })
      : undefined;

  const payload = mmPayload(action, { srcChainKey: chain.key, token: token.address, amount, hubWallet });
  if (!payload) throw notBuilt(action, chain);
  const deposit = { srcChainKey: chain.key, srcAddress: address, token: token.address, amount, hubWallet, payload };
  const spender = source.swapContract;
  const evm = source.adapter.family === "EVM";
  const [ran, allowance] = await Promise.all([
    reading(HUB, () => simulateMmDeposit(deposit)),
    // The native coin goes with the deposit as its value, and only an EVM asset manager takes a token by allowance:
    // nothing to approve.
    token.isNative || !evm ? amount : reading(chain, () => tokenAllowance(chain.key, token.address, address, spender)),
  ]);
  if (!ran) throw hubRefused(action, side);
  const built = evm
    ? await depositSteps(action, source, token, deposit, allowance)
    : await nonEvmDeposit(action, source, deposit);

  return ready(
    { action, srcChainKey: chain.key, srcAddress: address, hubWallet, token: token.address, amount, payload, reserve },
    {
      chain,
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
  for (const read of [position, payout]) read.catch(() => {});
  const reserve = await reserveOf(side);
  const { summary } = await position;
  const { hubWallet } = summary;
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
  const [ran] = await Promise.all([
    reading(HUB, () => simulateMmMessage({ srcChainKey: chain.key, srcAddress: address, hubWallet, payload })),
    probed(source),
  ]);
  if (!ran) throw hubRefused(action, side);

  const { after } = healthFactor;
  const low = lowersHealthFactor(summary, reserve, action, after) && after < HEALTH_FACTOR_WARN;
  const step = await checked(action, chain, () =>
    source.adapter.message(source, { kind: action, sender: address, hubWallet, payload }),
  );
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
 * Who a payout goes to, never one that burns it: the address given for the payout chain, else the wallet's own where
 * that is an address there too (the chain it signs on, or one EVM chain from another). Any other pair needs it given.
 */
function recipientOf(
  input: MmBorrowInput,
  from: { chain: ChainInfo; source: Source; address: string },
  to: ChainInfo,
  toType: string,
): string {
  const own = to.key === from.chain.key || (toType === "EVM" && from.source.adapter.family === "EVM");
  if (!input.toAddress && !own) throw addressesNeeded(["toAddress"], from.chain, to, "moneyMarket");
  const toAddress = input.toAddress ? checkAddress(input.toAddress, to, "toAddress", "moneyMarket") : from.address;
  if (toType === "EVM" && same(toAddress, EVM_BURN_ADDRESS)) {
    const field = input.toAddress ? "toAddress" : "address";
    throw new ActionError("INVALID_ADDRESS", `That address burns whatever it receives on ${to.name}.`, {
      details: { field },
      recovery: ask(field),
    });
  }
  return toAddress;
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
 * A supply's or a repay's steps: an approve of exactly the amount to the chain's pinned asset manager when the
 * allowance is short (after a reset to zero when it isn't zero), then the SDK's deposit, which must call that asset
 * manager and carry value only for the native coin.
 */
async function depositSteps(
  kind: MmInAction,
  source: Source,
  token: CatalogToken,
  deposit: MmDepositParams,
  allowance: bigint,
): Promise<{ steps: Step[]; batch?: Batch }> {
  const { srcAddress: from, amount } = deposit;
  const spender = source.swapContract;
  const tx = await buildMmDeposit(deposit);
  if (!tx || !same(tx.to, spender) || (token.isNative ? tx.value === 0n : tx.value !== 0n)) {
    throw notBuilt(kind, source.chain);
  }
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
    { kind, chainId, tx: toStepTx({ from, to: tx.to, value: tx.value.toString(), data: tx.data }, chainId) },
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
    "action" | "srcChainKey" | "srcAddress" | "hubWallet" | "token" | "dstChainKey" | "dstAddress"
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
