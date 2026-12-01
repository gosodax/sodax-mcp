/**
 * Prepared bridges in this process's memory: the default, for stdio, local runs and tests. A restart loses them.
 * Copies in and out, as Redis does, so callers see the same behaviour from both.
 */

import {
  type BridgeClaim,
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
  // Per key, its builds not yet sent, in the order they were kept.
  private readonly openByKey = new Map<string, Set<string>>();
  // The claimed build of each deposit tx.
  private readonly byTx = new Map<string, string>();

  async reserve(keyHash: string, now: number, bridge?: PreparedBridge): Promise<BridgeRoom> {
    this.sweepNow(now);
    const byKey = this.openByKey.get(keyHash);
    if (byKey && byKey.size >= MAX_OPEN_PER_KEY) return { full: "key", retryAt: this.firstExpiry(byKey) };
    if (this.bridges.size >= MAX_BRIDGES) return { full: "store", retryAt: this.firstExpiry(this.bridges.keys()) };
    if (bridge) {
      this.bridges.set(bridge.bridgeId, structuredClone(bridge));
      this.openByKey.set(keyHash, (byKey ?? new Set()).add(bridge.bridgeId));
    }
    return {};
  }

  /** When the first of `ids` expires: every build not sent yet lives as long, so the first one kept goes first. */
  private firstExpiry(ids: Iterable<string>): number {
    for (const bridgeId of ids) {
      const bridge = this.bridges.get(bridgeId);
      if (bridge) return bridge.expiresAt;
    }
    return 0;
  }

  async get(bridgeId: string, now: number): Promise<PreparedBridge | undefined> {
    const bridge = this.find(bridgeId, now);
    return bridge && structuredClone(bridge);
  }

  async discard(bridgeId: string): Promise<void> {
    const bridge = this.bridges.get(bridgeId) ?? this.claimed.get(bridgeId);
    if (bridge) this.drop(bridge);
  }

  async claim(bridgeId: string, txHash: string, now: number, keepUntil: number): Promise<BridgeClaim> {
    const bridge = this.find(bridgeId, now);
    if (!bridge) return "gone";
    if (bridge.depositTxHash === txHash) return "claimed";
    if (this.holder(txHash, now)) return "elsewhere";
    if (bridge.depositTxHash) return "taken";
    bridge.depositTxHash = txHash;
    this.byTx.set(txHash, bridgeId);
    bridge.expiresAt = keepUntil;
    this.bridges.delete(bridgeId);
    this.unopen(bridge);
    this.makeClaimedRoom();
    this.claimed.set(bridgeId, bridge);
    return "claimed";
  }

  async holderOf(txHash: string, now: number): Promise<string | undefined> {
    return this.holder(txHash, now);
  }

  private holder(txHash: string, now: number): string | undefined {
    const bridgeId = this.byTx.get(txHash);
    return bridgeId !== undefined && this.find(bridgeId, now) ? bridgeId : undefined;
  }

  /** The oldest claimed builds already handed over go until there's room; one not handed over stays, past the cap. */
  private makeClaimedRoom(): void {
    for (const bridge of this.claimed.values()) {
      if (this.claimed.size < MAX_CLAIMED) return;
      if (bridge.handedOver) this.drop(bridge);
    }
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
    this.byTx.clear();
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
    if (bridge.depositTxHash) this.byTx.delete(bridge.depositTxHash);
    this.unopen(bridge);
  }

  private unopen({ keyHash, bridgeId }: PreparedBridge): void {
    const open = this.openByKey.get(keyHash);
    open?.delete(bridgeId);
    if (open?.size === 0) this.openByKey.delete(keyHash);
  }
}
