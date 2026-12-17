/**
 * A per-module response cache: an entry expires `ttlMs` after it was stored.
 * The data API and solver clients each keep one, which `sodax_refresh_cache` clears
 * and reports per cache; the swap tools' balance cache (5 s) is left to expire.
 */

import { CACHE_DURATION_MS } from "../constants.js";

export class TtlCache {
  // Insertion order is age order (`set` moves a key to the end), which eviction relies on.
  private readonly entries = new Map<string, { data: unknown; storedAt: number }>();

  /** `maxEntries` bounds a cache keyed by what callers pass. */
  constructor(
    private readonly ttlMs = CACHE_DURATION_MS,
    private readonly maxEntries = Number.POSITIVE_INFINITY,
  ) {}

  get<T>(key: string): T | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (Date.now() - entry.storedAt > this.ttlMs) {
      this.entries.delete(key);
      return null;
    }
    return entry.data as T;
  }

  set(key: string, data: unknown): void {
    const now = Date.now();
    this.entries.delete(key);
    // Full: oldest first, what expired goes, then live entries until there's room.
    if (this.entries.size >= this.maxEntries) {
      for (const [stored, entry] of this.entries) {
        if (now - entry.storedAt <= this.ttlMs && this.entries.size < this.maxEntries) break;
        this.entries.delete(stored);
      }
    }
    this.entries.set(key, { data, storedAt: now });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  /**
   * What `read` gives for `key`, read once while it is fresh and shared by the callers that arrive while it runs. A
   * failed read, or a value `keep` refuses, isn't kept.
   */
  shared<T>(key: string, read: () => Promise<T>, keep: (value: T) => boolean = () => true): Promise<T> {
    const held = this.get<Promise<T>>(key);
    if (held) return held;
    const reading = Promise.resolve().then(read);
    this.set(key, reading);
    const forget = () => {
      if (this.get(key) === reading) this.delete(key);
    };
    reading.then(value => {
      if (!keep(value)) forget();
    }, forget);
    return reading;
  }

  clear(): void {
    this.entries.clear();
  }

  stats(): { size: number; keys: string[] } {
    return { size: this.entries.size, keys: Array.from(this.entries.keys()) };
  }
}
