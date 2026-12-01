/**
 * Quotes in this process's memory: the default, for stdio, local runs and tests. A restart loses them (README,
 * Operating the swap tools). Copies in and out, as Redis does, so callers see the same behaviour from both.
 */

import { MAX_OPEN_PER_CLIENT, addOpen, freesAt, removeOpen } from "../signWindow.js";
import {
  type CachedQuote,
  type HandedOver,
  MAX_QUOTES,
  MAX_QUOTES_PER_KEY,
  type OpenQuotes,
  type QuoteStore,
  type RelayClaim,
  type Room,
  type UnusedQuote,
  evictionRank,
  outranked,
} from "./quoteStore.js";

const unused = (quote: CachedQuote, reason: UnusedQuote["reason"]): UnusedQuote => ({
  quoteId: quote.quoteId,
  srcChainKey: quote.srcChainKey,
  dstChainKey: quote.dstChainKey,
  keyHash: quote.keyHash,
  reason,
});

export class MemoryQuoteStore implements QuoteStore {
  readonly kind = "memory";
  // Insertion order is age order, which eviction relies on.
  private readonly quotes = new Map<string, CachedQuote>();
  // Per key, and per client, its unclaimed quotes.
  private readonly openByKey = new Map<string, Set<string>>();
  private readonly openByClient = new Map<string, Set<string>>();
  // Until when a call's relay for refund runs, in epoch ms, and that call's token, by quoteId.
  private readonly relaying = new Map<string, { until: number; token: string }>();

  async reserve(keyHash: string, clientId: string | undefined, now: number, quote?: CachedQuote): Promise<Room> {
    const dropped: UnusedQuote[] = [];
    const keyRetry = this.ownerRoom(this.openByKey.get(keyHash), MAX_QUOTES_PER_KEY, now, dropped);
    if (keyRetry !== undefined) return { full: "key", retryAt: keyRetry, unused: dropped };
    const clientRetry = clientId && this.ownerRoom(this.openByClient.get(clientId), MAX_OPEN_PER_CLIENT, now, dropped);
    if (clientRetry) return { full: "client", retryAt: clientRetry, unused: dropped };
    if (this.quotes.size >= MAX_QUOTES && !this.makeRoom(now, dropped)) return { full: "store", unused: dropped };
    if (quote) {
      this.quotes.set(quote.quoteId, structuredClone(quote));
      addOpen(this.openByKey, keyHash, quote.quoteId);
      if (quote.clientId) addOpen(this.openByClient, quote.clientId, quote.quoteId);
    }
    return { unused: dropped };
  }

  /**
   * At `max` quotes in `open`, the one that frees first gives way if it can: undefined then, or when there's room;
   * otherwise when it can (epoch ms).
   */
  private ownerRoom(
    open: Set<string> | undefined,
    max: number,
    now: number,
    dropped: UnusedQuote[],
  ): number | undefined {
    if (!open || open.size < max) return undefined;
    let first: CachedQuote | undefined;
    for (const quoteId of open) {
      const quote = this.quotes.get(quoteId);
      if (quote && (!first || freesAt(quote) < freesAt(first))) first = quote;
    }
    if (!first) return undefined;
    if (freesAt(first) > now) return freesAt(first);
    this.drop(first);
    dropped.push(unused(first, first.expiresAt <= now ? "expired" : "evicted"));
    return undefined;
  }

  /** Drops expired quotes, then if still full the oldest one in `evictionRank` order. */
  private makeRoom(now: number, dropped: UnusedQuote[]): boolean {
    dropped.push(...this.sweepNow(now));
    if (this.quotes.size < MAX_QUOTES) return true;
    // The oldest quote of each rank, in one pass.
    const oldest: (CachedQuote | undefined)[] = [];
    for (const cached of this.quotes.values()) {
      const rank = evictionRank(cached, now);
      if (rank === undefined || oldest[rank]) continue;
      oldest[rank] = cached;
      if (rank === 0) break;
    }
    const evicted = oldest.find(Boolean);
    if (!evicted) return false;
    this.drop(evicted);
    if (evicted.depositTxHash === undefined) dropped.push(unused(evicted, "evicted"));
    return true;
  }

  private sweepNow(now: number): UnusedQuote[] {
    const dropped: UnusedQuote[] = [];
    for (const cached of this.quotes.values()) {
      if (cached.expiresAt > now) continue;
      this.drop(cached);
      if (cached.depositTxHash === undefined) dropped.push(unused(cached, "expired"));
    }
    return dropped;
  }

  private drop(quote: CachedQuote): void {
    this.quotes.delete(quote.quoteId);
    this.relaying.delete(quote.quoteId);
    this.release(quote);
  }

  /** No longer counts toward its key's or its client's cap: claimed, or gone. */
  private release(quote: CachedQuote): void {
    removeOpen(this.openByKey, quote.keyHash, quote.quoteId);
    if (quote.clientId) removeOpen(this.openByClient, quote.clientId, quote.quoteId);
  }

  async get(quoteId: string): Promise<CachedQuote | undefined> {
    const quote = this.quotes.get(quoteId);
    return quote && structuredClone(quote);
  }

  async discard(quoteId: string): Promise<void> {
    const quote = this.quotes.get(quoteId);
    if (quote) this.drop(quote);
  }

  async claim(quoteId: string, txHash: string): Promise<"claimed" | "taken" | "gone"> {
    const quote = this.quotes.get(quoteId);
    if (!quote) return "gone";
    if (quote.depositTxHash === undefined) {
      quote.depositTxHash = txHash;
      this.release(quote);
    }
    return quote.depositTxHash === txHash ? "claimed" : "taken";
  }

  async set(quoteId: string, fields: Pick<CachedQuote, "submitRetryAt" | "submitRefused">): Promise<void> {
    const quote = this.quotes.get(quoteId);
    if (quote) Object.assign(quote, fields);
  }

  async setSubmitted(quoteId: string): Promise<void> {
    const quote = this.quotes.get(quoteId);
    if (quote && !quote.handedOver) quote.handedOver = "submitted";
  }

  async handOver(quote: CachedQuote & { handedOver: HandedOver }): Promise<void> {
    const stored = this.quotes.get(quote.quoteId);
    if (!stored) {
      this.quotes.set(quote.quoteId, structuredClone(quote));
      return;
    }
    if (outranked(quote.handedOver, stored.handedOver)) return;
    stored.handedOver = quote.handedOver;
    stored.expiresAt = Math.max(stored.expiresAt, quote.expiresAt);
  }

  async claimRelay(quoteId: string, now: number, until: number, token: string): Promise<RelayClaim> {
    const quote = this.quotes.get(quoteId);
    if (!quote) return "go";
    if (quote.handedOver) return quote.handedOver;
    const busyUntil = this.relaying.get(quoteId)?.until ?? 0;
    if (busyUntil > now) return { busyUntil };
    this.relaying.set(quoteId, { until, token });
    return "go";
  }

  async releaseRelay(quoteId: string, token: string): Promise<void> {
    if (this.relaying.get(quoteId)?.token === token) this.relaying.delete(quoteId);
  }

  async hold(quoteId: string, until: number): Promise<void> {
    const quote = this.quotes.get(quoteId);
    if (quote) quote.heldUntil = until;
  }

  async trackedSince(quoteId: string, txHash: string, now: number): Promise<number | undefined> {
    const quote = this.quotes.get(quoteId);
    if (!quote) return undefined;
    if (quote.trackedSince?.txHash !== txHash) quote.trackedSince = { txHash, at: now };
    return quote.trackedSince.at;
  }

  async open(now: number): Promise<OpenQuotes> {
    return this.openNow(now);
  }

  openNow(now: number): OpenQuotes {
    let open = 0;
    let until = 0;
    for (const quote of this.quotes.values()) {
      if (quote.handedOver || quote.expiresAt <= now) continue;
      open++;
      until = Math.max(until, quote.expiresAt);
    }
    return { open, until };
  }

  async sweep(now: number): Promise<UnusedQuote[]> {
    return this.sweepNow(now);
  }

  async clear(): Promise<void> {
    this.quotes.clear();
    this.openByKey.clear();
    this.openByClient.clear();
    this.relaying.clear();
  }

  async close(): Promise<void> {}
}
