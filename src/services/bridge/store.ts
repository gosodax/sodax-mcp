/**
 * Prepared bridges, each bound to the API key that prepared it, for submit and track to use: in memory, or in Redis
 * when `REDIS_URL` is set (`useBridgeStore`). A build is to be sent within 5 minutes and is kept 30 more, as a swap
 * quote is kept 30 minutes past its deadline. Nothing on chain stops a later send, so a build not sent yet never gives
 * way: a full store refuses new ones instead. Once its deposit is checked it's kept a day: track submits the deposit,
 * and proves a delivery to Sonic, only with it, and a bridge relayed by hand can take hours. Past `MAX_CLAIMED` the
 * oldest one the backend or an operator already has gives way. Without it (gone, or a restart in memory), a deposit the
 * backend doesn't have yet is left to the operator (`unknown_bridge`), and one it has is still followed.
 */

import { randomUUID } from "node:crypto";
import { logger } from "../logger.js";
import { callerKeyHash, runWithRequestContext } from "../requestContext.js";
import { ActionError } from "../shared/errors.js";
import {
  type BridgeClaim,
  type BridgeHandOver,
  type BridgeRoom,
  type BridgeStore,
  CLAIMED_RETENTION_MS,
  type OpenBridges,
  type PreparedBridge,
} from "./bridgeStore.js";
import { MemoryBridgeStore } from "./memoryBridgeStore.js";

export type { PreparedBridge } from "./bridgeStore.js";

/** How long a build is offered for signing: the prepare result's `expiresAt`. */
export const SIGN_WINDOW_MS = 5 * 60 * 1000;
export const SIGN_WINDOW_TEXT = `${SIGN_WINDOW_MS / 60_000} minutes`;
// Kept this long past it, as a swap quote past its deadline: a deposit sent near the end is still submitted.
const GRACE_MS = 30 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;

let store: BridgeStore = new MemoryBridgeStore();
let sweepTimer: NodeJS.Timeout | undefined;

/** Swaps the store, at startup. Redis may hold expired builds already, so it's swept from now on. */
export function useBridgeStore(next: BridgeStore): void {
  stopSweeping();
  store = next;
  startSweeping();
}

export function bridgeStoreKind(): BridgeStore["kind"] {
  return store.kind;
}

export async function closeBridgeStore(): Promise<void> {
  stopSweeping();
  await store.close();
}

/**
 * Makes room for a build, or refuses (`BridgeStore.reserve`). Checked before a bridge is built, so a refusal costs no
 * upstream call, and again when it's kept.
 */
export async function checkBridgeRoom() {
  const now = Date.now();
  refuseIfFull(await store.reserve(callerKeyHash(), now), now);
}

/** Keeps a build, or refuses as `checkBridgeRoom` does. */
export async function putBridge(
  entry: Omit<PreparedBridge, "bridgeId" | "keyHash" | "expiresAt">,
): Promise<PreparedBridge> {
  const keyHash = callerKeyHash();
  const now = Date.now();
  const bridge: PreparedBridge = {
    ...entry,
    bridgeId: randomUUID(),
    keyHash,
    expiresAt: now + SIGN_WINDOW_MS + GRACE_MS,
  };
  let room: BridgeRoom;
  try {
    room = await store.reserve(keyHash, now, bridge);
  } catch (error) {
    // A call that timed out may store it all the same, and it would count toward the caps until it expires.
    if (error instanceof ActionError && error.code === "UPSTREAM_UNAVAILABLE") {
      void store.discard(bridge.bridgeId).catch(() => {});
    }
    throw error;
  }
  refuseIfFull(room, now);
  startSweeping();
  return bridge;
}

const FULL = {
  key: "This API key has too many open bridges.",
  store: "This server holds too many open bridges right now.",
};

/** Room comes back when the first build holding it expires. */
function refuseIfFull(room: BridgeRoom, now: number): void {
  if (!room.full) return;
  throw new ActionError("RATE_LIMITED", FULL[room.full], {
    nextStep:
      "Tell the user too many bridges were prepared here and not yet sent, and wait retryAfterSec seconds before preparing again. sodax_bridge_preview still works meanwhile: it holds none.",
    details: { retryAfterSec: Math.max(1, Math.ceil((room.retryAt - now) / 1000)) },
  });
}

/** A kept build, while it lasts. */
export function getBridge(bridgeId: string): Promise<PreparedBridge | undefined> {
  return store.get(bridgeId, Date.now());
}

/** Binds a checked deposit to its build, atomically: one build, one deposit, and one deposit, one build. */
export async function claimBridge(bridge: PreparedBridge, txHash: string): Promise<BridgeClaim> {
  const now = Date.now();
  const keepUntil = now + CLAIMED_RETENTION_MS;
  const claim = await store.claim(bridge.bridgeId, txHash, now, keepUntil);
  if (claim === "claimed" && bridge.depositTxHash === undefined) {
    bridge.depositTxHash = txHash;
    bridge.expiresAt = keepUntil;
  }
  return claim;
}

/**
 * The caller's build that `txHash` is the checked deposit of, on `chainKey`: a tx named with another bridgeId, or
 * with one prepared again, is followed with it. Another key's build is none of the caller's.
 */
export async function bridgeHolding(txHash: string, chainKey: string): Promise<PreparedBridge | undefined> {
  const now = Date.now();
  const bridgeId = await store.holderOf(txHash, now);
  const bridge = bridgeId === undefined ? undefined : await store.get(bridgeId, now);
  const held = bridge?.keyHash === callerKeyHash() && bridge.request.srcChainKey === chainKey;
  return held && bridge.depositTxHash === txHash ? bridge : undefined;
}

/**
 * The build's deposit is the backend's, or an operator's to relay: see `handedOver`. That already happened, so a store
 * that fails here is logged, not the caller's error: told to retry, the agent would have the deposit submitted again.
 */
export async function markHandedOver(bridge: PreparedBridge, how: BridgeHandOver): Promise<void> {
  bridge.handedOver = how;
  const submittedAt = how === "submitted" ? Date.now() : undefined;
  if (submittedAt !== undefined) bridge.submittedAt = submittedAt;
  await store.handOver(bridge.bridgeId, how, submittedAt).catch(error => {
    logger.error(
      { err: error, "bridge.id": bridge.bridgeId },
      "Couldn't record a bridge's hand-over in the bridge store",
    );
  });
}

/**
 * Builds a restart would strand, for `/health`: not sent yet, or sent and not yet handed over. In memory a deposit is
 * submitted only against its build, so a deploy waits until `open` is 0 or `openUntil` has passed.
 */
export async function openBridges(now = Date.now()): Promise<{ open: number; openUntil: string | null }> {
  return toOpen(await store.open(now));
}

const toOpen = ({ open, until }: OpenBridges) => ({ open, openUntil: open > 0 ? new Date(until).toISOString() : null });

/** For the heartbeat and the shutdown log, which can't wait: in Redis, what the last read found. */
export function openBridgeCount(): number | undefined {
  return store.openNow(Date.now())?.open;
}

/** What a restart would lose now, for the stop and crash alerts: in memory, the open builds; Redis keeps them. */
export function bridgesLostOnRestart(): string | undefined {
  if (store.kind === "redis") return undefined;
  const open = openBridgeCount() ?? 0;
  return open > 0
    ? `${open} open bridge(s) lost. A deposit made from one alerts as "Bridge deposit without its build"`
    : undefined;
}

function startSweeping(): void {
  // Created outside any request, so its runs don't carry the one that started it.
  sweepTimer ??= runWithRequestContext({}, () =>
    setInterval(() => void store.sweep(Date.now()).catch(() => {}), SWEEP_INTERVAL_MS).unref(),
  );
}

function stopSweeping(): void {
  clearInterval(sweepTimer);
  sweepTimer = undefined;
}

/** Test only. */
export async function clearBridgeStore(): Promise<void> {
  await store.clear();
}
