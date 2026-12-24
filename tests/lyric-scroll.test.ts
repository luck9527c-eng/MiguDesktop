import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LYRIC_SCROLL_CONFIG,
  advanceSyncLyricScrollState,
  advanceStaticLyricScrollState,
  computeOverflowPx,
  createSyncLyricScrollState,
  createStaticLyricScrollState,
  getStaticScrollCycleMs,
  getStaticScrollOffset,
  getStaticScrollReturnMs,
  getStaticScrollTravelMs,
  getSyncScrollOffset,
  isLyricOverflowing,
} from '../src/shared/lyric-scroll';

describe('lyric scroll overflow measurement', () => {
  it('returns 0 when the text fits or inputs are invalid', () => {
    expect(computeOverflowPx(200, 200)).toBe(0);
    expect(computeOverflowPx(180, 200)).toBe(0);
    expect(computeOverflowPx(Number.NaN, 200)).toBe(0);
    expect(computeOverflowPx(200, Number.POSITIVE_INFINITY)).toBe(0);
    expect(computeOverflowPx(200, 0)).toBe(0);
    expect(computeOverflowPx(0, 200)).toBe(0);
    expect(computeOverflowPx(200, -10)).toBe(0);
    expect(computeOverflowPx(-10, -20)).toBe(0);
  });

  it('rounds fractional overflow up and treats <=1px as non-scrolling', () => {
    expect(computeOverflowPx(200.2, 200)).toBe(1);
    expect(isLyricOverflowing(1)).toBe(false);
    expect(getStaticScrollOffset(1, 5000)).toBe(0);
    expect(getSyncScrollOffset(1, 0.5)).toBe(0);
    expect(computeOverflowPx(200.6, 200)).toBe(1);
    expect(computeOverflowPx(201.2, 200)).toBe(2);
    expect(isLyricOverflowing(2)).toBe(true);
    expect(getStaticScrollOffset(2, 2000)).toBeLessThan(0);
  });
});

describe('synced lyric scroll linked to sweep progress', () => {
  const overflow = 120;

  it('holds at the start, pans smoothly through the middle, and holds at the end', () => {
    expect(getSyncScrollOffset(overflow, 0)).toBe(0);
    expect(
      getSyncScrollOffset(overflow, DEFAULT_LYRIC_SCROLL_CONFIG.syncStartHoldRatio),
    ).toBe(0);
    const early = getSyncScrollOffset(overflow, 0.3);
    const middle = getSyncScrollOffset(overflow, 0.5);
    const late = getSyncScrollOffset(overflow, 0.75);
    expect(early).toBeLessThan(0);
    expect(middle).toBeLessThan(early);
    expect(late).toBeLessThan(middle);
    expect(
      getSyncScrollOffset(
        overflow,
        1 - DEFAULT_LYRIC_SCROLL_CONFIG.syncEndHoldRatio,
      ),
    ).toBe(-overflow);
    expect(getSyncScrollOffset(overflow, 0.9)).toBe(-overflow);
    expect(getSyncScrollOffset(overflow, 1)).toBe(-overflow);
  });

  it('clamps out-of-range progress and disables scrolling for reduced motion', () => {
    expect(getSyncScrollOffset(overflow, -1)).toBe(0);
    expect(getSyncScrollOffset(overflow, 2)).toBe(-overflow);
    expect(getSyncScrollOffset(overflow, 0.5, true)).toBe(0);
    expect(getSyncScrollOffset(overflow, Number.NaN)).toBe(0);
    expect(getSyncScrollOffset(overflow, Number.POSITIVE_INFINITY)).toBe(0);
    expect(getSyncScrollOffset(0, 0.5)).toBe(0);
    expect(
      getSyncScrollOffset(overflow, 0.5, false, {
        ...DEFAULT_LYRIC_SCROLL_CONFIG,
        syncStartHoldRatio: Number.NaN,
        syncEndHoldRatio: Number.POSITIVE_INFINITY,
      }),
    ).toBeLessThan(0);
  });

  it('resets to 0px immediately when switching to a new lyric line', () => {
    let state = createSyncLyricScrollState();
    let update = advanceSyncLyricScrollState(state, {
      key: 'line-a',
      overflowPx: overflow,
      sweepRatio: 0.5,
    });
    state = update.state;
    expect(update.offsetPx).toBe(0);

    update = advanceSyncLyricScrollState(state, {
      key: 'line-a',
      overflowPx: overflow,
      sweepRatio: 0.5,
    });
    state = update.state;
    expect(update.offsetPx).toBeLessThan(-5);

    update = advanceSyncLyricScrollState(state, {
      key: 'line-b',
      overflowPx: overflow,
      sweepRatio: 0.5,
    });
    state = update.state;
    expect(state.key).toBe('line-b');
    expect(update.offsetPx).toBe(0);

    update = advanceSyncLyricScrollState(state, {
      key: 'line-b',
      overflowPx: overflow,
      sweepRatio: 0.5,
      reducedMotion: true,
    });
    expect(update.offsetPx).toBe(0);
  });
});

describe('static repetitive lyric scroll timeline', () => {
  const overflow = 120;
  const travel = getStaticScrollTravelMs(overflow); // 3000ms at 40px/s
  const cycle = getStaticScrollCycleMs(overflow);
  const returnMs = getStaticScrollReturnMs(travel);
  const startPause = DEFAULT_LYRIC_SCROLL_CONFIG.staticStartPauseMs;
  const endPause = DEFAULT_LYRIC_SCROLL_CONFIG.staticEndPauseMs;

  it('computes timing from a comfortable reading speed', () => {
    expect(travel).toBe(3000);
    expect(returnMs).toBe(900);
    expect(cycle).toBe(startPause + travel + endPause + returnMs);
    expect(getStaticScrollCycleMs(2)).toBeGreaterThan(0);
    const smallTravel = getStaticScrollTravelMs(4);
    expect(smallTravel).toBe(DEFAULT_LYRIC_SCROLL_CONFIG.staticMinTravelMs);
  });

  it('pauses at the start, pans smoothly, pauses at the end, then resets smoothly', () => {
    expect(getStaticScrollOffset(overflow, 0)).toBe(0);
    expect(getStaticScrollOffset(overflow, startPause - 1)).toBe(0);
    const panEarly = getStaticScrollOffset(overflow, startPause + travel * 0.25);
    const panMid = getStaticScrollOffset(overflow, startPause + travel * 0.5);
    const panLate = getStaticScrollOffset(overflow, startPause + travel * 0.75);
    expect(panEarly).toBeLessThan(0);
    expect(panMid).toBeLessThan(panEarly);
    expect(panLate).toBeLessThan(panMid);
    expect(getStaticScrollOffset(overflow, startPause + travel)).toBe(-overflow);
    expect(getStaticScrollOffset(overflow, startPause + travel + endPause - 1)).toBe(
      -overflow,
    );
    const returning = getStaticScrollOffset(
      overflow,
      startPause + travel + endPause + returnMs / 2,
    );
    expect(returning).toBeLessThan(0);
    expect(returning).toBeGreaterThan(-overflow);
    expect(getStaticScrollOffset(overflow, cycle - 1)).toBeLessThan(0);
    expect(getStaticScrollOffset(overflow, cycle)).toBe(0);
    expect(getStaticScrollOffset(overflow, cycle + startPause + travel)).toBe(
      -overflow,
    );
  });

  it('returns 0 for reduced motion and invalid or non-overflowing inputs', () => {
    expect(getStaticScrollOffset(overflow, startPause + travel, true)).toBe(0);
    expect(getStaticScrollOffset(overflow, Number.NaN)).toBe(0);
    expect(getStaticScrollOffset(0, 5000)).toBe(0);
    expect(getStaticScrollOffset(1, 5000)).toBe(0);
  });
});

describe('static scroll state resets', () => {
  const overflow = 120;

  it('advances elapsed time, wraps at the cycle boundary and resets on text/key changes', () => {
    let state = createStaticLyricScrollState();
    state = advanceStaticLyricScrollState(state, {
      key: 'line-a',
      overflowPx: overflow,
      deltaMs: 0,
    });
    expect(state).toEqual({ key: 'line-a', overflowPx: overflow, elapsedMs: 0 });
    state = advanceStaticLyricScrollState(state, {
      key: 'line-a',
      overflowPx: overflow,
      deltaMs: 1000,
    });
    expect(state.elapsedMs).toBe(1000);
    state = advanceStaticLyricScrollState(state, {
      key: 'line-a',
      overflowPx: overflow,
      deltaMs: 500,
    });
    expect(state.elapsedMs).toBe(1500);

    // Text content change (new key) resets the timer and lets the offset restart at 0.
    const textChanged = advanceStaticLyricScrollState(state, {
      key: 'line-b',
      overflowPx: overflow,
      deltaMs: 500,
    });
    expect(textChanged.elapsedMs).toBe(0);
    expect(getStaticScrollOffset(overflow, textChanged.elapsedMs)).toBe(0);

    // Viewport/font change updates overflow and resets the timeline too.
    const overflowChanged = advanceStaticLyricScrollState(state, {
      key: 'line-a',
      overflowPx: 160,
      deltaMs: 500,
    });
    expect(overflowChanged).toEqual({
      key: 'line-a',
      overflowPx: 160,
      elapsedMs: 0,
    });

    const cycle = getStaticScrollCycleMs(overflow);
    const wrapped = advanceStaticLyricScrollState(
      { ...state, elapsedMs: cycle - 100 },
      { key: 'line-a', overflowPx: overflow, deltaMs: 250 },
    );
    expect(wrapped.elapsedMs).toBe(150);
  });

  it('stays at 0ms for reduced motion and non-overflowing lines', () => {
    const state = createStaticLyricScrollState('line-a');
    const active = advanceStaticLyricScrollState(
      { ...state, overflowPx: overflow, elapsedMs: 2000 },
      { key: 'line-a', overflowPx: overflow, deltaMs: 16, reducedMotion: true },
    );
    expect(active.elapsedMs).toBe(0);
    expect(getStaticScrollOffset(overflow, active.elapsedMs, true)).toBe(0);

    const noOverflow = advanceStaticLyricScrollState(
      { key: 'line-a', overflowPx: 0, elapsedMs: 2000 },
      { key: 'line-a', overflowPx: 0, deltaMs: 16 },
    );
    expect(noOverflow.elapsedMs).toBe(0);
  });
});
