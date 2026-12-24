/**
 * Small insertion-ordered bounded cache used in the long-lived preload and
 * main-world runtimes. Updating an existing key refreshes its recency; once
 * the limit is exceeded the oldest entry is evicted so per-track catalogs and
 * lyric payloads can never grow without bound over a long session.
 */
export class BoundedCache<K, V> {
  private readonly entries = new Map<K, V>();
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    const limit = Math.floor(maxEntries);
    if (!Number.isFinite(maxEntries) || limit < 1) {
      throw new RangeError('BoundedCache maxEntries must be a positive number');
    }
    this.maxEntries = limit;
  }

  get size(): number {
    return this.entries.size;
  }

  has(key: K): boolean {
    return this.entries.has(key);
  }

  get(key: K): V | undefined {
    return this.entries.get(key);
  }

  set(key: K, value: V): this {
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
    return this;
  }

  delete(key: K): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  keys(): IterableIterator<K> {
    return this.entries.keys();
  }

  values(): IterableIterator<V> {
    return this.entries.values();
  }

  entriesIterator(): IterableIterator<[K, V]> {
    return this.entries.entries();
  }

  [Symbol.iterator](): IterableIterator<[K, V]> {
    return this.entries.entries();
  }
}

export class BoundedSet<T> {
  private readonly cache: BoundedCache<T, true>;

  constructor(maxEntries: number) {
    this.cache = new BoundedCache<T, true>(maxEntries);
  }

  get size(): number {
    return this.cache.size;
  }

  has(value: T): boolean {
    return this.cache.has(value);
  }

  add(value: T): this {
    this.cache.set(value, true);
    return this;
  }

  delete(value: T): boolean {
    return this.cache.delete(value);
  }

  clear(): void {
    this.cache.clear();
  }

  values(): IterableIterator<T> {
    return this.cache.keys();
  }

  [Symbol.iterator](): IterableIterator<T> {
    return this.cache.keys();
  }
}

export const CATALOG_CACHE_LIMIT = 500;
export const LYRICS_RAW_CACHE_LIMIT = 40;
export const AUDIO_TITLE_CACHE_LIMIT = 500;
