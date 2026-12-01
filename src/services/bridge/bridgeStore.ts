/**
 * Where prepared bridges are kept: in memory by default, in Redis when `REDIS_URL` is set. Both apply the same rules;
 * `store.ts` is what the bridge tools call.
 */

import type { BridgeRequest, BuiltBridge } from "./bridgeApi.js";

export interface PreparedBridge {
  bridgeId: string;
  /** SHA-256 of the API key that prepared it: only that key can use it. */
  keyHash: string;
  /** The preparing client's hashed IP, over HTTP. */
  clientId?: string;
  /** Epoch ms: the build is no longer offered for signing. */
  signBy: number;
  /** Epoch ms: the record goes. */
  expiresAt: number;
  request: BridgeRequest;
  relayData: BuiltBridge["relayData"];
  /** What the recipient gets, in the received token's base units. */
  delivered: bigint;
  /** From Sonic, the deposit tx the wallet signs: a hub tx logs no message to check it by, so the tx itself is. */
  deposit?: { to: string; data: string; value: string };
  /** The deposit checked as this build's: one build, one deposit. */
  depositTxHash?: string;
  /**
   * Its deposit is the backend's (`row`: read there, `submitted`: submitted here) or an operator's to relay (refused by
   * submit-tx): a restart no longer strands it. The latest stands: a resubmit refused, or a row an operator made.
   */
  handedOver?: BridgeHandOver;
  /** Epoch ms of the last submit here: a row the backend lost is submitted again, at most once a minute. */
  submittedAt?: number;
  /**
   * Epoch ms: a track call with a well-formed hash holds it this long, its deposit maybe on the way. Only a deposit
   * checked as its own (`depositTxHash`) keeps it for good.
   */
  heldUntil?: number;
}

export type BridgeHandOver = "row" | "submitted" | "submitted_differently" | "submit_refused";

export const MAX_BRIDGES = 10_000;
export const MAX_OPEN_PER_KEY = 1_000;
// Only a deposit checked on chain against its build makes a claimed one: nothing but real bridges fills them.
export const MAX_CLAIMED = 10_000;
// Track submits the deposit, and proves a delivery to Sonic, only with its build; a bridge relayed by hand takes hours.
export const CLAIMED_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Whether a new build fits; if not, whose cap is full and when the first build holding it can give way (epoch ms). */
export type BridgeRoom = { full?: undefined } | { full: "key" | "client" | "store"; retryAt: number };

/** The builds a restart would strand: how many, and when the last of them goes (epoch ms). */
export type OpenBridges = { open: number; until: number };

/**
 * A method that weighs expiry takes the caller's clock. `get` returns a copy; a change to a build that's gone is a
 * no-op.
 */
export interface BridgeStore {
  readonly kind: "memory" | "redis";
  /**
   * Room for one more build of `keyHash` (and `clientId`): drops expired builds; then, at the key's or the client's
   * cap of builds not yet sent, or with the store full of them, the one there that frees first (`freesAt`) gives way
   * if it's `releasable`. A deposit sent that late is still followed without its build, as after a restart. With
   * `bridge`, stores it in the same step, so two at once can't both take the last place.
   */
  reserve(keyHash: string, clientId: string | undefined, now: number, bridge?: PreparedBridge): Promise<BridgeRoom>;
  get(bridgeId: string, now: number): Promise<PreparedBridge | undefined>;
  /** Drops a build whose `reserve` failed: a Redis that answered too late may have stored it all the same. */
  discard(bridgeId: string): Promise<void>;
  /**
   * Atomic: binds a checked deposit to its build, then kept until `keepUntil`, past `MAX_CLAIMED` too: past it the
   * oldest claimed one already handed over gives way. `taken` when another tx holds it, `gone` once it expired.
   */
  claim(bridgeId: string, txHash: string, now: number, keepUntil: number): Promise<"claimed" | "taken" | "gone">;
  /** Holds a build with no deposit until `until` (epoch ms): see `heldUntil`. */
  hold(bridgeId: string, until: number): Promise<void>;
  /** The latest way its deposit was handed over; `submittedAt` with a submit. */
  handOver(bridgeId: string, how: BridgeHandOver, submittedAt?: number): Promise<void>;
  open(now: number): Promise<OpenBridges>;
  /** For the heartbeat and the stop message: memory's now, Redis's as the last read found them. */
  openNow(now: number): OpenBridges | undefined;
  /** Drops the expired builds. */
  sweep(now: number): Promise<void>;
  /** Test only. */
  clear(): Promise<void>;
  close(): Promise<void>;
}
