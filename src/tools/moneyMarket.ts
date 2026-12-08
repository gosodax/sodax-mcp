/**
 * Money market tools: the `moneyMarket` profile, off unless `SODAX_MONEY_MARKET_TOOLS_ENABLED` is set, and only for a
 * connection with an API key. A supply, withdraw, borrow or repay is one transaction on the user's chain that has
 * their hub wallet run a fixed call list on the pool: no quote, deadline or cancel. The token lookup and balance tools
 * serve it too, with for: moneyMarket.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { HUB_CHAIN_KEY } from "@sodax/types";
import { z } from "zod";
import { sameHex } from "../constants.js";
import { HEALTH_FACTOR_WARN, mostOut } from "../services/moneyMarket/guards.js";
import {
  collateralDropToLiquidation,
  positionOf,
  positionsOf,
  shownHealthFactor,
  shownRows,
} from "../services/moneyMarket/position.js";
import { prepareBorrow, prepareRepay, prepareSupply, prepareWithdraw } from "../services/moneyMarket/prepare.js";
import { SIGN_WINDOW_TEXT } from "../services/moneyMarket/records.js";
import {
  type Market,
  type MarketChain,
  type PayoutRoom,
  listMarkets,
  tokensOf,
} from "../services/moneyMarket/reserves.js";
import { trackMoneyMarketWaiting } from "../services/moneyMarket/track.js";
import type { MmPosition, MmReserve, MmUserRow } from "../services/moneyMarket/types.js";
import { getRequestContext } from "../services/requestContext.js";
import { ActionError, TRACK_TOOL } from "../services/shared/errors.js";
import { amountText, formatUnits } from "../services/shared/units.js";
import { mmReserves } from "../services/sodax.js";
import { registerActionTool } from "./actionTool.js";
import {
  marketsDecision,
  positionDecision,
  positionsDecision,
  prepareDecision,
  trackDecision,
} from "./decisions/moneyMarket.js";
import { addressArg, amountArg, chainArg, screened, textArg, tokenArg, txHashArg } from "./swap.js";

const MONEY_MARKET_MODULE = { module: "moneyMarket" } as const;
const TRACK = TRACK_TOOL.moneyMarket;
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const PREPARE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const CHAIN_FORMS = 'name, ticker or key, e.g. "Arbitrum", "Solana" or "0xa4b1.arbitrum", or EVM chain id';
const SOURCES =
  "It can start from any EVM chain, Sonic included, or from Solana, Stellar, NEAR or Injective; another chain is refused with the ones that work.";
const PAYOUT_SOURCES =
  "It can start from any EVM chain, Sonic included, or from Solana, Sui, Stellar, NEAR or Injective; another chain is refused with the ones that work.";
const PAYOUT =
  "paid out on that chain or another (toChain; toAddress is then required unless both are EVM chains). Off an EVM chain the payout chain's rate limit can't be read, and the result says so (payoutUnchecked)";

const percentOf = (bps: number) => bps / 100;
const usdText = (value: number | null) => value?.toFixed(2) ?? null;
const unitsOrNull = (amount: bigint | null, decimals: number) =>
  amount === null ? null : formatUnits(amount, decimals);

const HELD = `It holds the action for ${SIGN_WINDOW_TEXT} to be sent in (expiresAt), so call it once the user is ready to sign. This server never signs or moves funds.`;
const OWN_POSITION = "It must be signed on the position's chain and from its address: a position belongs to that pair.";
const ANY_POSITION =
  "It can be paid from any chain it starts from, for the signer's own position there or another one (toChain, toAddress).";

// What a supply and a repay take; a function, so each tool gets its own schema.
const sendArgs = (verb: string, amount: string) => ({
  chain: chainArg().describe(`The chain the user's wallet signs on: ${CHAIN_FORMS}.`),
  token: tokenArg().describe(`Token the user ${verb} on that chain: symbol ("USDC"), contract address, or "native".`),
  amount: amountArg(amount),
  address: textArg(128, 1).describe(
    "The user's wallet on that chain, which sends it; its position there is the one acted on unless toChain or toAddress names another.",
  ),
  toChain: chainArg()
    .optional()
    .describe(
      "The chain of the position acted on, when it isn't the one signed on: one a withdraw can start from here, so what is put in can be taken back out. Omit it for that chain.",
    ),
  toAddress: addressArg().describe(
    "The address whose position on toChain (or on chain) is acted on. Omit it for the signing wallet's own address, which works on the chain it signs on and from one EVM chain to another; any other pair needs it. Only that address can withdraw the position, signing on its chain: a wallet's own address, never a token account, a program or contract, or a hubWallet from a result.",
  ),
});

// What a withdraw and a borrow take: where the position is, and where the tokens go.
const payoutArgs = (noun: string, amount: string) => ({
  chain: chainArg().describe(
    `The position's chain (sodax_mm_position finds it): only there can the ${noun} be signed. ${CHAIN_FORMS}.`,
  ),
  address: textArg(128, 1).describe(`The position's own address, which signs the ${noun}.`),
  token: tokenArg().describe(
    `Token the user receives: symbol ("USDC"), contract address, or "native". It is looked up on toChain when that is given, else on chain.`,
  ),
  amount: amountArg(amount),
  toChain: chainArg()
    .optional()
    .describe(
      "The chain the tokens are paid out to: an EVM chain (Sonic included), Solana, Sui, Stellar, NEAR or Injective. Omit it to be paid on the chain it is signed on.",
    ),
  toAddress: addressArg().describe(
    "Recipient on the payout chain, as that chain spells an address. Omit it to pay the signing wallet's own address, which works on the chain it signs on and from one EVM chain to another; any other pair needs it. Never a hubWallet from a result.",
  ),
});

/** One word for whether anything works on a reserve; `borrowingEnabled` and the caps say the rest. */
const stateOf = (reserve: MmReserve) =>
  !reserve.active ? "retired" : reserve.paused ? "paused" : reserve.frozen ? "frozen" : "open";

function payoutOut(payout: PayoutRoom, decimals: number) {
  const { rateLimit } = payout;
  return {
    available: unitsOrNull(payout.available, decimals),
    held: unitsOrNull(payout.held, decimals),
    ...(payout.rateLimitUnchecked && { rateLimitUnchecked: true }),
    rateLimit: rateLimit && {
      available: formatUnits(rateLimit.available, decimals),
      max: formatUnits(rateLimit.max, decimals),
      refillPerHour: formatUnits(rateLimit.ratePerSecond * 3600n, decimals),
    },
  };
}

const chainOut = ({ chain, token, supply, payout, payoutUnread }: MarketChain) => ({
  chain,
  token: { symbol: token.symbol, address: token.address },
  ...(supply !== undefined && {
    supply: supply && { supported: supply.supported, room: unitsOrNull(supply.room, token.decimals) },
  }),
  ...(payout !== undefined && { payout: payout && payoutOut(payout, token.decimals) }),
  ...(payoutUnread && { payoutUnread }),
});

/**
 * A reserve in token units and percents. A full list names each reserve's chains only: 244 rows of figures are not read
 * at once.
 */
function marketOut({ reserve, readOnly, chains }: Market, narrowed: boolean) {
  const units = (amount: bigint | null) => unitsOrNull(amount, reserve.decimals);
  return {
    symbol: reserve.symbol,
    vault: reserve.vault,
    state: stateOf(reserve),
    readOnly,
    supplyApyPercent: reserve.supplyApyPercent,
    borrowApyPercent: reserve.borrowApyPercent,
    borrowingEnabled: reserve.borrowingEnabled,
    collateral: reserve.collateral,
    ltvPercent: percentOf(reserve.ltvBps),
    liquidationThresholdPercent: percentOf(reserve.liquidationThresholdBps),
    liquidity: units(reserve.availableLiquidity),
    supplied: units(reserve.totalSupplied),
    supplyCap: units(reserve.supplyCap),
    borrowed: units(reserve.totalBorrowed),
    borrowCap: units(reserve.borrowCap),
    priceUsd: reserve.priceUsd,
    ...(reserve.eModes.length > 0 && {
      eModes: reserve.eModes.map(mode => ({
        categoryId: mode.categoryId,
        label: mode.label,
        ltvPercent: percentOf(mode.ltvBps),
        liquidationThresholdPercent: percentOf(mode.liquidationThresholdBps),
        collateral: mode.collateral,
        borrowable: mode.borrowable,
      })),
    }),
    ...(narrowed
      ? { chains: chains.map(chainOut) }
      : { onChains: [...new Set(chains.map(({ chain }) => chain.name))] }),
  };
}

/**
 * A row in token units, with the reserve's tokens on the position's chain: what a withdraw or a repay there names. Where
 * it supplied, `maxWithdraw` (`null`: it can't be worked out now).
 */
const rowOut = (row: MmUserRow, chainKey: string, maxWithdraw: bigint | null | undefined) => ({
  symbol: row.symbol,
  vault: row.vault,
  supplied: formatUnits(row.supplied, row.decimals),
  suppliedUsd: usdText(row.suppliedUsd),
  ...(maxWithdraw !== undefined && { maxWithdraw: unitsOrNull(maxWithdraw, row.decimals) }),
  borrowed: formatUnits(row.borrowed, row.decimals),
  borrowedUsd: usdText(row.borrowedUsd),
  usedAsCollateral: row.usedAsCollateral,
  tokens: tokensOf(row.vault, chainKey).map(({ symbol, address }) => ({ symbol, address })),
});

/** A position's figures in token units, USD and percents: what every read of one shows. */
function positionOut({ summary }: MmPosition, rows: ReturnType<typeof rowOut>[]) {
  return {
    hubWallet: summary.hubWallet,
    healthFactor: summary.healthFactor === null ? null : shownHealthFactor(summary.healthFactor),
    collateralUsd: usdText(summary.collateralUsd),
    debtUsd: usdText(summary.debtUsd),
    availableToBorrowUsd: usdText(summary.availableToBorrowUsd),
    collateralDropToLiquidationPercent: collateralDropToLiquidation(summary.healthFactor),
    loanToValuePercent: percentOf(Math.round(summary.loanToValue * 10_000)),
    liquidationThresholdPercent: percentOf(Math.round(summary.liquidationThreshold * 10_000)),
    eModeCategoryId: summary.eModeCategoryId,
    rows,
  };
}

/** A failed read of the pool, as the tools say it. */
function hubUnavailable(error: unknown): never {
  if (error instanceof ActionError) throw error;
  throw new ActionError("CHAIN_UNAVAILABLE", "Couldn't read the money market on the SODAX hub right now.", {
    details: { chainKey: HUB_CHAIN_KEY },
  });
}

export function registerMoneyMarketTools(server: McpServer): void {
  registerActionTool(
    server,
    "sodax_mm_markets",
    "List the SODAX money market's reserves: what a supply earns and a borrow costs a year, how much can be borrowed against each (LTV) and its liquidation threshold, the liquidity left, the caps, and whether it is open, frozen or paused. With a chain or a token, each reserve also says per chain how much can still be supplied from it and how much can be paid out to it now: a payout is bounded by what SODAX holds of the token for that chain and by the chain's rate limit, not by the pool's liquidity alone. Only an EVM chain's or NEAR's rate limit can be read: elsewhere the figure is what SODAX holds, marked rateLimitUnchecked. A full list leaves those per-chain figures out.",
    {
      chain: chainArg()
        .optional()
        .describe(`Keep the reserves with a token on this chain, and that chain's figures: ${CHAIN_FORMS}.`),
      token: tokenArg()
        .optional()
        .describe(
          'Keep the reserve of this token: a symbol ("USDC"), a contract address, or "native" with a chain. Without a chain, every chain the reserve\'s token is on is shown.',
        ),
      action: z
        .enum(["supply", "borrow"])
        .optional()
        .describe(
          "Keep only the reserves open for it now. supply: not frozen or paused and under its cap; borrow: borrowing on, liquidity left and under its cap.",
        ),
    },
    READ,
    async args => {
      const markets = await listMarkets(args).catch(hubUnavailable);
      const narrowed = args.chain !== undefined || args.token !== undefined;
      return {
        status: "ok",
        reserves: markets.map(market => marketOut(market, narrowed)),
        ...marketsDecision(markets, args),
      };
    },
    MONEY_MARKET_MODULE,
  );

  registerActionTool(
    server,
    "sodax_mm_position",
    "Read an address's money market position: what it supplied and borrowed per reserve, in the token and USD, its health factor (under 1 it can be liquidated; null with no debt), how far every collateral price can fall before that (collateralDropToLiquidationPercent, debt's prices as they are) and what it can still borrow: in USD, and per reserve the most a withdraw (a row's maxWithdraw) and a borrow (maxBorrow; a reserve left out can't be borrowed now) can be, before the payout chain's own bound, which a prepare checks. Those leave the health factor at 1 at the least, unless targetHealthFactor asks for more room. A position belongs to a chain and an address (those it was supplied from, unless a supply named others): it sits in the SODAX account (hubWallet: no key signs for it, so never a toAddress) of that chain and address, so the same address has a separate position per chain. Without a chain, every chain the address is one on is read, and each position found is listed (positions), without the max figures.",
    {
      address: textArg(128, 1).describe(
        "The position's own address: the one that supplied, unless a supply named it as toAddress.",
      ),
      chain: chainArg()
        .optional()
        .describe(
          `The position's chain, the one it supplied from unless a supply named another: ${CHAIN_FORMS}. Omit it to find the address's positions on every chain.`,
        ),
      targetHealthFactor: z
        .number()
        .min(1)
        .max(100)
        .optional()
        .describe(
          `With a chain: the health factor maxWithdraw and maxBorrow leave the position at, at the least; 1 when omitted, which a prepare refuses to go under. A prepare warns under ${HEALTH_FACTOR_WARN} (low_health_factor), so ${HEALTH_FACTOR_WARN} gives the most without that warning.`,
        ),
    },
    READ,
    async args => {
      if (args.chain === undefined) {
        const read = await positionsOf(args.address);
        const { address, chainsRead, positions, unread } = read;
        return {
          status: "ok",
          address,
          chainsRead: chainsRead.map(({ key }) => key),
          positions: positions.map(position => ({
            chain: position.chain,
            ...positionOut(
              position,
              shownRows(position.summary).map(row => rowOut(row, position.chain.key, undefined)),
            ),
          })),
          ...(unread.length > 0 && { unread }),
          ...positionsDecision(read),
        };
      }
      // Read beside the position, of the same snapshot, and awaited after it: a refusal of the position stands.
      const reading = mmReserves();
      reading.catch(() => {});
      const position = await positionOf(args.chain, args.address);
      const { chain, address, summary } = position;
      const reserves = await reading.catch(hubUnavailable);
      const floor = args.targetHealthFactor;
      const rows = shownRows(summary).map(row => {
        const reserve = row.supplied > 0n ? reserves.find(({ vault }) => sameHex(vault, row.vault)) : undefined;
        return rowOut(row, chain.key, reserve && mostOut(summary, reserve, "withdraw", floor));
      });
      return {
        status: "ok",
        chain,
        address,
        ...positionOut(position, rows),
        ...(floor !== undefined && { maxAtHealthFactor: floor }),
        maxBorrow: reserves.flatMap(reserve => {
          const most = tokensOf(reserve.vault).length > 0 ? mostOut(summary, reserve, "borrow", floor) : null;
          return most
            ? [{ symbol: reserve.symbol, vault: reserve.vault, amount: formatUnits(most, reserve.decimals) }]
            : [];
        }),
        ...positionDecision(position, rows.length, floor),
      };
    },
    MONEY_MARKET_MODULE,
  );

  // A supply and a repay differ in their words and their prepare alone, as do a withdraw and a borrow.
  const sends = [
    {
      name: "sodax_mm_supply_prepare",
      description: `Prepare a supply to the SODAX money market for the user's wallet to sign: the transactions in order (on an EVM chain an approve if the allowance is short, then a deposit that carries the supply; on any other chain the deposit alone) and the actionId ${TRACK} needs. What is supplied earns the reserve's rate and, where the reserve counts as collateral, backs a borrow; it sits in the position of the chain and address that sent it, or of toChain and toAddress, not in the wallet. ${SOURCES} An amount of "max" supplies the wallet's whole balance of a token as read now; not of the native coin, which pays the fees too. It refuses an amount the wallet doesn't hold or the reserve or the chain's cap can't take, naming what fits. ${HELD}`,
      args: sendArgs(
        "supplies",
        'Amount the user supplies, in token units, or "max" for the wallet\'s whole balance of a token (not the native coin)',
      ),
      prepare: prepareSupply,
    },
    {
      name: "sodax_mm_repay_prepare",
      description: `Prepare a repay of a money market debt for the user's wallet to sign: the transactions in order (on an EVM chain an approve if the allowance is short, then a deposit that carries the repay; on any other chain the deposit alone), the health factor before and after, and the actionId ${TRACK} needs. ${ANY_POSITION} ${SOURCES} An amount of "max" repays the debt as read now, never more: interest that accrues before the hub runs it may leave dust owed. It refuses an amount above the debt or the wallet's balance. ${HELD}`,
      args: sendArgs("repays", 'Amount the user repays, in token units, or "max" for the whole debt as read now'),
      prepare: prepareRepay,
    },
  ] as const;
  for (const { name, description, args, prepare } of sends) {
    registerActionTool(
      server,
      name,
      description,
      args,
      PREPARE,
      async input => {
        const quote = await prepare({ ...input, amount: amountText(input.amount) });
        return { ...quote, ...prepareDecision(quote) };
      },
      MONEY_MARKET_MODULE,
    );
  }

  const payouts = [
    {
      name: "sodax_mm_withdraw_prepare",
      description: `Prepare a withdraw from a money market position for the user's wallet to sign: one message from the wallet to its SODAX account, which takes the tokens out of the pool, ${PAYOUT}; no token leaves the wallet. It returns the step, the health factor before and after, and the actionId ${TRACK} needs. ${OWN_POSITION} ${PAYOUT_SOURCES} An amount of "max" withdraws everything supplied of that token as read now; a whole position is one withdraw per row of sodax_mm_position. It refuses an amount that would leave the health factor under 1, more than is supplied, or more than the payout chain can pay now, naming what it can; under 1.5 the result says so, for the user to agree before signing. ${HELD}`,
      args: payoutArgs("withdraw", 'Amount to withdraw, in token units, or "max" for everything supplied'),
      prepare: prepareWithdraw,
    },
    {
      name: "sodax_mm_borrow_prepare",
      description: `Prepare a borrow against a money market position for the user's wallet to sign: one message from the wallet to its SODAX account, which borrows from the pool, ${PAYOUT}; no token leaves the wallet. It returns the step, the health factor before and after, and the actionId ${TRACK} needs. ${OWN_POSITION} ${PAYOUT_SOURCES} A borrow is a debt that accrues interest and can be liquidated when the health factor falls under 1; a partner fee set on this connection is taken from what is paid out (partnerFee). It refuses an amount above what the collateral allows or the payout chain can pay now, naming what fits; under a health factor of 1.5 the result says so, for the user to agree before signing. ${HELD}`,
      args: payoutArgs("borrow", "Amount to borrow, in token units"),
      prepare: prepareBorrow,
    },
  ] as const;
  for (const { name, description, args, prepare } of payouts) {
    registerActionTool(
      server,
      name,
      description,
      args,
      PREPARE,
      async input => {
        const { partnerFee } = getRequestContext();
        const quote = await prepare({ ...input, amount: amountText(input.amount) }, partnerFee);
        return { ...quote, ...prepareDecision(quote) };
      },
      MONEY_MARKET_MODULE,
    );
  }

  registerActionTool(
    server,
    TRACK,
    "Where a sent money market supply, repay, borrow or withdraw is, and safe to call again at any time. Call it right after the user's wallet sends the action's transaction, since its first call is what hands the transaction to the SODAX relay (from Sonic, only a payout to another chain goes through it); then follow each result's nextAction until terminal is true, or its nextStep. It reports the relay's status of the transaction where the relay carries it, then whether the lending pool on the SODAX hub did the action, and for a borrow or a withdraw whether the tokens arrived, with a SodaxScan link to the action (sodaxScanUrl). This server never signs or moves funds.",
    {
      txHash: txHashArg().describe(
        "Hash of the supply, repay, borrow or withdraw step's transaction on the chain it was signed on, as that chain's wallet shows it (EVM: 0x and 64 hex characters; Solana: a base58 signature), not the approve's. From a batch, the transaction hash wallet_getCallsStatus reports, not the batch id.",
      ),
      actionId: screened(z.string().trim().toLowerCase().uuid(), {
        notHex64: "an actionId",
        trackTool: TRACK,
      }).describe("The actionId from the sodax_mm_*_prepare call whose last step this transaction is."),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async args => {
      const result = await trackMoneyMarketWaiting(args);
      return { ...result, ...trackDecision(result) };
    },
    MONEY_MARKET_MODULE,
  );
}
