/**
 * Prepared bridges in this process's memory: the default, for stdio, local runs and tests. A restart loses them.
 * Copies in and out, as Redis does, so callers see the same behaviour from both.
 */

import { MAX_OPEN_PER_CLIENT, addOpen, freesAt, releasable, removeOpen } from "../signWindow.js";
import {
  type BridgeHandOver,
  type BridgeRoom,
  type BridgeStore,
  MAX_BRIDGES,
  MAX_CLAIMED,
  MAX_OPEN_PER_KEY,
  type OpenBridges,
  type PreparedBridge,
} from "./bridgeStore.js";

export class MemoryBridgeStore implements BridgeStore {
  readonly kind = "memory";
  // Builds not yet sent, and builds with a checked deposit. Within each every record lives as long, so insertion order
  // is expiry order, which the sweep relies on, and claim order, which `makeClaimedRoom` does.
  private readonly bridges = new Map<string, PreparedBridge>();
  private readonly claimed = new Map<string, PreparedBridge>();
  // Per key, and per client, its builds not yet sent.
  private readonly openByKey = new Map<string, Set<string>>();
  private readonly openByClient = new Map<string, Set<string>>();

  async reserve(
    keyHash: string,
    clientId: string | undefined,
    now: number,
    bridge?: PreparedBridge,
  ): Promise<BridgeRoom> {
    this.sweepNow(now);
    const byKey = this.openByKey.get(keyHash);
    const byClient = clientId === undefined ? undefined : this.openByClient.get(clientId);
    const full =
      this.room(byKey, byKey?.size ?? 0, MAX_OPEN_PER_KEY, now, "key") ??
      this.room(byClient, byClient?.size ?? 0, MAX_OPEN_PER_CLIENT, now, "client") ??
      this.room(this.bridges.keys(), this.bridges.size, MAX_BRIDGES, now, "store");
    if (full) return full;
    if (bridge) {
      this.bridges.set(bridge.bridgeId, structuredClone(bridge));
      addOpen(this.openByKey, keyHash, bridge.bridgeId);
      if (bridge.clientId) addOpen(this.openByClient, bridge.clientId, bridge.bridgeId);
    }
    return {};
  }

  /** At `max` builds in `ids`, the one that frees first gives way if it can; otherwise the refusal. */
  private room(
    ids: Iterable<string> | undefined,
    size: number,
    max: number,
    now: number,
    full: "key" | "client" | "store",
  ): BridgeRoom | undefined {
    if (!ids || size < max) return undefined;
    let first: PreparedBridge | undefined;
    for (const bridgeId of ids) {
      const bridge = this.bridges.get(bridgeId);
      if (bridge && (!first || freesAt(bridge) < freesAt(first))) first = bridge;
    }
    if (!first) return undefined;
    if (!releasable(first, now)) return { full, retryAt: freesAt(first) };
    this.drop(first);
    return undefined;
  }

  async get(bridgeId: string, now: number): Promise<PreparedBridge | undefined> {
    const bridge = this.find(bridgeId, now);
    return bridge && structuredClone(bridge);
  }

  async discard(bridgeId: string): Promise<void> {
    const bridge = this.bridges.get(bridgeId) ?? this.claimed.get(bridgeId);
    if (bridge) this.drop(bridge);
  }

  async claim(bridgeId: string, txHash: string, now: number, keepUntil: number): Promise<"claimed" | "taken" | "gone"> {
    const bridge = this.find(bridgeId, now);
    if (!bridge) return "gone";
    if (bridge.depositTxHash) return bridge.depositTxHash === txHash ? "claimed" : "taken";
    bridge.depositTxHash = txHash;
    bridge.expiresAt = keepUntil;
    this.bridges.delete(bridgeId);
    this.unopen(bridge);
    this.makeClaimedRoom();
    this.claimed.set(bridgeId, bridge);
    return "claimed";
  }

  /** The oldest claimed builds already handed over go until there's room; one not handed over stays, past the cap. */
  private makeClaimedRoom(): void {
    for (const bridge of this.claimed.values()) {
      if (this.claimed.size < MAX_CLAIMED) return;
      if (bridge.handedOver) this.drop(bridge);
    }
  }

  async hold(bridgeId: string, until: number): Promise<void> {
    const bridge = this.bridges.get(bridgeId) ?? this.claimed.get(bridgeId);
    if (bridge) bridge.heldUntil = until;
  }

  async handOver(bridgeId: string, how: BridgeHandOver, submittedAt?: number): Promise<void> {
    const bridge = this.bridges.get(bridgeId) ?? this.claimed.get(bridgeId);
    if (!bridge) return;
    bridge.handedOver = how;
    if (submittedAt !== undefined) bridge.submittedAt = submittedAt;
  }

  async open(now: number): Promise<OpenBridges> {
    return this.openNow(now);
  }

  openNow(now: number): OpenBridges {
    this.sweepNow(now);
    let open = 0;
    let until = 0;
    for (const bridge of [...this.bridges.values(), ...this.claimed.values()]) {
      if (bridge.handedOver) continue;
      open++;
      until = Math.max(until, bridge.expiresAt);
    }
    return { open, until };
  }

  async sweep(now: number): Promise<void> {
    this.sweepNow(now);
  }

  async clear(): Promise<void> {
    this.bridges.clear();
    this.claimed.clear();
    this.openByKey.clear();
    this.openByClient.clear();
  }

  async close(): Promise<void> {}

  /** A kept build, dropped once it expires. */
  private find(bridgeId: string, now: number): PreparedBridge | undefined {
    const bridge = this.bridges.get(bridgeId) ?? this.claimed.get(bridgeId);
    if (!bridge || bridge.expiresAt > now) return bridge;
    this.drop(bridge);
    return undefined;
  }

  private sweepNow(now: number): void {
    for (const kept of [this.bridges, this.claimed]) {
      for (const bridge of kept.values()) {
        if (bridge.expiresAt > now) break;
        this.drop(bridge);
      }
    }
  }

  private drop(bridge: PreparedBridge): void {
    this.bridges.delete(bridge.bridgeId);
    this.claimed.delete(bridge.bridgeId);
    this.unopen(bridge);
  }

  private unopen({ keyHash, clientId, bridgeId }: PreparedBridge): void {
    removeOpen(this.openByKey, keyHash, bridgeId);
    if (clientId) removeOpen(this.openByClient, clientId, bridgeId);
  }
}
