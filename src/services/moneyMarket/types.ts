/**
 * What the money market's services and tools share: types, and the action list with its one guard. It imports nothing
 * at runtime, so the SDK wrapper, the reads, the follow and the prepares load without each other.
 *
 * Three units meet here, and each field names its own:
 * - a reserve's amounts and a record's `poolAmount` are base units of the **vault token** (`MmReserve.decimals`, 18 on
 *   every reserve so far);
 * - a chain's amounts (`VaultShare`, `RateLimit`, what the SDK's `build*Data` take) are base units of **that chain's
 *   token**, whose decimals differ by chain (USDC has 6 on Arbitrum and 18 on BSC);
 * - a tool result gives token units as a decimal string (`shared/units.ts`).
 */

import type { StoredRecord } from "../shared/recordStore.js";
import type { Batch, Step } from "../shared/sources/types.js";
import type { ChainInfo } from "../sodaxApi.js";

export const MM_ACTIONS = ["supply", "withdraw", "borrow", "repay"] as const;
export type MmAction = (typeof MM_ACTIONS)[number];

/** The actions that send a token from the wallet to the hub: one deposit carrying the call list. */
export type MmInAction = "supply" | "repay";
/** The actions that pay a token out to a chain: one message to the user's hub wallet, moving nothing from the wallet. */
export type MmOutAction = "withdraw" | "borrow";

export const isInAction = (action: MmAction | undefined): action is MmInAction =>
  action === "supply" || action === "repay";

/** An e-mode category a reserve is in: the pool's own figures for wallets that entered it. */
export interface MmReserveEMode {
  categoryId: number;
  label: string;
  /** The category's loan-to-value, in basis points: it replaces the reserve's own for a wallet in the category. */
  ltvBps: number;
  /** The category's liquidation threshold, in basis points, likewise. */
  liquidationThresholdBps: number;
  /** Whether the reserve counts as collateral at the category's figures. */
  collateral: boolean;
  /** Whether the reserve can be borrowed by a wallet in the category. */
  borrowable: boolean;
}

/**
 * One reserve of the lending pool on the hub. A reserve's asset is a SODAX vault token (`sodaUSDC`), not a chain's
 * token: a chain's token maps to its reserve by the `vault` of its packaged config entry.
 */
export interface MmReserve {
  /** The vault token's address on the hub: the pool's `underlyingAsset`, and the key every other type joins on. */
  vault: string;
  /** The vault token's symbol as the pool gives it (`sodaUSDC`). */
  symbol: string;
  /** The vault token's decimals: the unit of every bigint below. */
  decimals: number;
  /** What a supplier earns a year, compounded, in percent (4.2 is 4.2%). */
  supplyApyPercent: number;
  /** What a borrower pays a year, compounded, in percent. 0 where nothing is borrowed. */
  borrowApyPercent: number;
  /** The most that can be borrowed against it, in basis points of its value. 0: it is not collateral. */
  ltvBps: number;
  /** The share of its value that counts toward the health factor, in basis points. */
  liquidationThresholdBps: number;
  /**
   * What the pool can lend or pay out now, in vault token base units. A payout is bounded further by its chain. For
   * bnUSD, what can still be minted, as the SDK merges its reserves (gosodax/sodax-sdks#739).
   */
  availableLiquidity: bigint;
  /** The most the pool takes in all, in vault token base units. `null`: no cap. */
  supplyCap: bigint | null;
  /** The most the pool lends in all, in vault token base units. `null`: no cap. */
  borrowCap: bigint | null;
  /** Everything supplied, borrowed part included, with interest to now, in vault token base units. */
  totalSupplied: bigint;
  /** Everything borrowed, with interest to now, in vault token base units. */
  totalBorrowed: bigint;
  /** One vault token in USD. `null` when the pool's oracle gives no usable price. */
  priceUsd: number | null;
  /** No new supply or borrow; a withdraw or a repay still works. */
  frozen: boolean;
  /** Nothing works, a withdraw or a repay included. */
  paused: boolean;
  /** False for a reserve the pool retired: nothing works. */
  active: boolean;
  borrowingEnabled: boolean;
  /** Whether supplying it backs a borrow: the pool allows it and its LTV is above 0. */
  collateral: boolean;
  /** The e-mode categories it is in, with each one's own figures. Empty for most reserves. */
  eModes: MmReserveEMode[];
}

/** One reserve a wallet supplied to or borrowed from. */
export interface MmUserRow {
  /** The reserve, by its vault token's address. */
  vault: string;
  symbol: string;
  /** The vault token's decimals: the unit of `supplied` and `borrowed`. */
  decimals: number;
  /** Supplied with interest to now, in vault token base units. */
  supplied: bigint;
  /** In USD; `null` when the reserve has no usable price. */
  suppliedUsd: number | null;
  /** Borrowed with interest to now, in vault token base units. */
  borrowed: bigint;
  borrowedUsd: number | null;
  /** The wallet's own switch. It counts toward the health factor only if the reserve is collateral too. */
  usedAsCollateral: boolean;
}

/** A hub wallet's position in the pool, as the pool's own maths give it. */
export interface MmUserSummary {
  /** The hub wallet read: a user's own address on a chain maps to one (`userHubWallet`). */
  hubWallet: string;
  /**
   * Collateral at its liquidation threshold over debt: under 1 the position can be liquidated. `null` with no debt,
   * where the pool's own figure is unbounded.
   */
  healthFactor: number | null;
  /** Everything supplied that counts as collateral, in USD. */
  collateralUsd: number;
  /** Everything borrowed, in USD. */
  debtUsd: number;
  /** What can still be borrowed at the position's loan-to-value, in USD. 0 with no collateral. */
  availableToBorrowUsd: number;
  /** The collateral's weighted liquidation threshold, as a fraction (0.8 is 80%): the wallet's e-mode figures if it is in one. 0 with no collateral. */
  liquidationThreshold: number;
  /** The collateral's weighted loan-to-value, as a fraction, likewise. */
  loanToValue: number;
  /** The e-mode category the wallet entered. 0: none. */
  eModeCategoryId: number;
  /** Every reserve with a supply or a debt above zero, dust included. */
  rows: MmUserRow[];
}

/** A position as a user names it: by its chain and address, those it was supplied from unless a supply named others. */
export interface MmPosition {
  chain: ChainInfo;
  address: string;
  summary: MmUserSummary;
}

/**
 * One chain's share of a vault. A vault holds each chain's token apart, with a cap per chain: a supply from a chain
 * needs room under that chain's cap, and a payout to a chain is bounded by what the vault holds of that chain's token,
 * not by the pool's liquidity.
 */
export interface VaultShare {
  chainKey: string;
  /** The token's address on that chain. */
  token: string;
  /** Its asset on the hub, which the vault holds. */
  hubAsset: string;
  /** The decimals the vault counts this token in: the unit of `room` and `held`. */
  decimals: number;
  /** False: the vault takes no deposit of this chain's token, so a supply or a repay from there fails. */
  supported: boolean;
  /** What the vault still accepts from this chain, in base units of `decimals`: 0 at or over the cap. `null`: no cap. */
  room: bigint | null;
  /** What the vault holds of this chain's token, in base units of `decimals`: the most a payout there can be. */
  held: bigint;
}

/**
 * An EVM spoke's rate limit on one token: a token bucket every user shares, read on that chain. A payout above
 * `available` can't be delivered until it refills; another user's payout can use it between a prepare and the last
 * hop.
 */
export interface RateLimit {
  /** What can leave the chain's asset manager now, in the chain token's base units. */
  available: bigint;
  /** The bucket's size, in the chain token's base units. 0: the token has no limit set. */
  max: bigint;
  /** What the bucket regains each second, in the chain token's base units. */
  ratePerSecond: bigint;
}

/**
 * What a prepared action keeps for its track calls. Stored as JSON, so no bigint: amounts are decimal strings of
 * base units. Its `cancel*` facts (`RecordFacts`) are never set: nothing here is cancelled.
 */
export interface MmRecord extends StoredRecord {
  action: MmAction;
  /** The chain the user's wallet signs on, and its address there: what the relay keys the transaction on. */
  srcChainKey: string;
  srcAddress: string;
  /** The user's hub wallet for that chain and address: it runs the call list, and the pool's event names it. */
  hubWallet: string;
  /**
   * A supply or a repay for another position than the sender's own: its chain, address and hub wallet, which the pool's
   * event names instead of `hubWallet`.
   */
  position?: { chainKey: string; address: string; hubWallet: string };
  /** The chain token's address: the one sent from `srcChainKey` (supply, repay), or paid out on `dstChainKey`. */
  token: string;
  /**
   * The pool reserve the call list acts on (`mmPoolReserve`), which the pool's event names: an event of another
   * reserve in the same hub transaction is another action's.
   */
  poolReserve: string;
  /** The amount the call list hands the pool (`mmPoolAmount`, vault units, decimal): the pool's event names it. */
  poolAmount: string;
  /** What the relay takes with the transaction: the hub wallet and the call list it runs, as hex. */
  relayData: { address: string; payload: string };
  /** A withdraw's or a borrow's payout chain. Unset on a supply or a repay. */
  dstChainKey?: string;
  /**
   * From Sonic: the calldata of the transaction the wallet sends, which is the hub's own. The transaction carries it
   * whole, inside a smart wallet's call too (`checkSent`).
   */
  hubCalldata?: string;
}

/** What every action takes. */
interface MmInput {
  /** The chain the wallet signs on, as the user names it. */
  chain: string;
  /** A symbol, an address or "native", on that chain. */
  token: string;
  /** In token units, as the user gives it. */
  amount: string;
  /** The wallet's address on that chain. */
  address: string;
  /** The other side's chain: the position's for a supply or a repay, the payout's for a withdraw or a borrow. */
  toChain?: string;
  /** Its address there: `address` when left out, on `chain` itself or from one EVM chain to another: else required. */
  toAddress?: string;
}

/** A supply: from `address` on `chain` into the position of `toAddress` on `toChain`, the sender's own by default. */
export type MmSupplyInput = MmInput;

/** A repay of that position's debt: `amount` may be "max", the debt as read at prepare. */
export type MmRepayInput = MmInput;

/** A borrow: signed on `chain` from `address`, whose position it draws on, and paid out there unless `toChain` says. */
export type MmBorrowInput = MmInput;

/** A withdraw: `amount` may be "max", everything supplied as read at prepare. */
export type MmWithdrawInput = MmBorrowInput;

/** One side of an action, for the user to see before signing. */
export interface MmLeg {
  chain: ChainInfo;
  symbol: string;
  /** The token's address on that chain. */
  address: string;
  /** In token units. */
  amount: string;
}

/** A position's health factor around an action: `null` where there is no debt. */
export interface HealthFactors {
  before: number | null;
  after: number | null;
}

/** A prepared action: what the user sees, the steps to sign and the id its track call takes. */
export interface MmQuote {
  status: "ready";
  action: MmAction;
  /** The chain the wallet signs on, and its address there. */
  chain: ChainInfo;
  address: string;
  /** The user's SODAX hub wallet on Sonic, which runs the action and holds the position unless `position` names another. */
  hubWallet: string;
  /** A supply or a repay for another position than the signer's own: whose, on which chain, and its hub wallet. */
  position?: { chain: ChainInfo; address: string; hubWallet: string };
  /** The reserve acted on. */
  reserve: { vault: string; symbol: string };
  /** A supply or a repay: what leaves the wallet. */
  send?: MmLeg;
  /** A withdraw or a borrow: what the recipient gets, and who that is. */
  receive?: MmLeg;
  /** A borrow with the connection's partner fee: what it takes of the amount borrowed, in the token paid out. */
  partnerFee?: { amount: string; address: string };
  /**
   * A borrow: the debt taken on, the amount borrowed before any partner fee, in the token borrowed (`symbol`), owed by
   * the position on `chain`. No address: the debt is the hub vault's, not a token on that chain.
   */
  debt?: Omit<MmLeg, "address">;
  toAddress?: string;
  /** The amount was "max": what was read at prepare, which interest moves on by the time the hub runs it. */
  max?: true;
  /**
   * On a payout to a chain whose rate limit this server can't read (not an EVM spoke): only what SODAX holds for that
   * chain was checked, so a used-up limit can stop the payout.
   */
  payoutUnchecked?: "rate_limit";
  /** On a withdraw, a borrow and a repay. */
  healthFactor?: HealthFactors;
  /** A withdraw or a borrow that lowers the health factor to under the warn line: said to the user before signing. */
  lowHealthFactor?: true;
  actionId: string;
  /** ISO time: send the steps before it. Not an on-chain deadline: a later send lands unchecked, so prepare again. */
  expiresAt: string;
  expiresInSec: number;
  steps: Step[];
  /** From an EVM spoke with an approve: the approve and the deposit as one EIP-5792 batch, for a wallet that batches. */
  batch?: Batch;
}
