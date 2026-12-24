import { describe, expect, it } from 'vitest';
import {
  BoundedCache,
  BoundedSet,
} from '../src/shared/bounded-cache';

describe('BoundedCache', () => {
  it('evicts the oldest entry once the limit is exceeded', () => {
    const cache = new BoundedCache<string, number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.size).toBe(2);
    expect(cache.get('a')).toBe(1);

    cache.set('c', 3);
    expect(cache.size).toBe(2);
    expect(cache.has('a')).toBe(false);
    expect(cache.get('b')).toBe(2);
    expect(cache.get('c')).toBe(3);
    expect(Array.from(cache.keys())).toEqual(['b', 'c']);
  });

  it('refreshes recency when an existing key is updated', () => {
    const cache = new BoundedCache<string, string>(2);
    cache.set('a', 'old');
    cache.set('b', 'b');
    cache.set('a', 'new');
    cache.set('c', 'c');
    expect(cache.has('a')).toBe(true);
    expect(cache.get('a')).toBe('new');
    expect(cache.has('b')).toBe(false);
    expect(cache.get('c')).toBe('c');
  });

  it('supports deletion, clearing and rejects invalid capacities', () => {
    const cache = new BoundedCache<string, number>(2);
    cache.set('a', 1);
    expect(cache.delete('a')).toBe(true);
    expect(cache.delete('a')).toBe(false);
    cache.set('b', 2);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(() => new BoundedCache<string, number>(0)).toThrow(RangeError);
    expect(() => new BoundedCache<string, number>(-1)).toThrow(RangeError);
    expect(() => new BoundedCache<string, number>(0.5)).toThrow(RangeError);
    expect(() => new BoundedCache<string, number>(0.99)).toThrow(RangeError);
    expect(() => new BoundedCache<string, number>(Number.NaN)).toThrow(RangeError);
    expect(() => new BoundedCache<string, number>(Number.POSITIVE_INFINITY)).toThrow(
      RangeError,
    );

    const floored = new BoundedCache<string, number>(1.9);
    floored.set('x', 1);
    floored.set('y', 2);
    expect(floored.size).toBe(1);
    expect(floored.has('x')).toBe(false);
    expect(floored.get('y')).toBe(2);
  });
});

describe('BoundedSet', () => {
  it('bounds membership and preserves insertion order while evicting oldest', () => {
    const set = new BoundedSet<string>(3);
    set.add('a');
    set.add('b');
    set.add('c');
    set.add('d');
    expect(set.size).toBe(3);
    expect(set.has('a')).toBe(false);
    expect(Array.from(set)).toEqual(['b', 'c', 'd']);
    set.add('b');
    set.add('e');
    expect(set.has('c')).toBe(false);
    expect(Array.from(set.values())).toEqual(['d', 'b', 'e']);
  });
});
