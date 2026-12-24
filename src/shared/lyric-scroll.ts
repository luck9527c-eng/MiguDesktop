export interface LyricScrollConfig {
  readonly syncStartHoldRatio: number;
  readonly syncEndHoldRatio: number;
  readonly staticStartPauseMs: number;
  readonly staticEndPauseMs: number;
  readonly staticSpeedPxPerSec: number;
  readonly staticMinTravelMs: number;
  readonly staticMinReturnMs: number;
  readonly staticMaxReturnMs: number;
}

export const DEFAULT_LYRIC_SCROLL_CONFIG: LyricScrollConfig = {
  syncStartHoldRatio: 0.15,
  syncEndHoldRatio: 0.15,
  staticStartPauseMs: 1200,
  staticEndPauseMs: 1200,
  staticSpeedPxPerSec: 40,
  staticMinTravelMs: 650,
  staticMinReturnMs: 450,
  staticMaxReturnMs: 900,
};

export interface StaticLyricScrollState {
  readonly key: string;
  readonly overflowPx: number;
  readonly elapsedMs: number;
}

export interface SyncLyricScrollState {
  readonly key: string;
}

export interface SyncLyricScrollUpdate {
  readonly state: SyncLyricScrollState;
  readonly offsetPx: number;
}

export interface AdvanceStaticLyricScrollInput {
  readonly key: string;
  readonly overflowPx: number;
  readonly deltaMs: number;
  readonly reducedMotion?: boolean;
  readonly config?: LyricScrollConfig;
}

export interface AdvanceSyncLyricScrollInput {
  readonly key: string;
  readonly overflowPx: number;
  readonly sweepRatio: number;
  readonly reducedMotion?: boolean;
  readonly config?: LyricScrollConfig;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function easeInOutCubic(value: number): number {
  const t = clamp01(value);
  return t < 0.5
    ? 4 * t * t * t
    : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/**
 * Visible horizontal overflow of a nowrap lyric span inside its line viewport.
 * Returns 0 for invalid inputs or when the text fits. A result of 1px is still
 * treated as non-scrolling by the offset helpers below (sub-pixel rounding
 * tolerance).
 */
export function computeOverflowPx(
  textWidth: number,
  viewportWidth: number,
): number {
  if (
    !Number.isFinite(textWidth) ||
    !Number.isFinite(viewportWidth) ||
    textWidth <= 0 ||
    viewportWidth <= 0
  ) {
    return 0;
  }
  const overflow = Math.ceil(textWidth - viewportWidth);
  return overflow > 0 ? overflow : 0;
}

export function isLyricOverflowing(overflowPx: number): boolean {
  return Number.isFinite(overflowPx) && overflowPx > 1;
}

/**
 * Linked scroll for the currently sung synced lyric line. The first and last
 * 15% of the line's sweep progress hold the start/end readable, while the
 * middle 70% smoothly pans from 0 to -overflowPx.
 */
export function getSyncScrollOffset(
  overflowPx: number,
  sweepRatio: number,
  reducedMotion = false,
  config: LyricScrollConfig = DEFAULT_LYRIC_SCROLL_CONFIG,
): number {
  if (reducedMotion || !isLyricOverflowing(overflowPx)) return 0;
  const progress = Number.isFinite(sweepRatio) ? clamp01(sweepRatio) : 0;
  const startHold = clamp01(config.syncStartHoldRatio);
  const endHold = clamp01(config.syncEndHoldRatio);
  const scrollStart = Math.min(startHold, 0.49);
  const scrollEnd = Math.max(scrollStart + 0.0001, 1 - endHold);
  if (progress <= scrollStart) return 0;
  if (progress >= scrollEnd) return -overflowPx;
  const local = (progress - scrollStart) / (scrollEnd - scrollStart);
  return -overflowPx * easeInOutCubic(local);
}

export function createSyncLyricScrollState(
  key = '',
): SyncLyricScrollState {
  return { key };
}

/**
 * Sync scroll state resets the pan to 0px immediately when the active lyric
 * line changes; subsequent frames follow the line's sweep ratio.
 */
export function advanceSyncLyricScrollState(
  state: SyncLyricScrollState,
  input: AdvanceSyncLyricScrollInput,
): SyncLyricScrollUpdate {
  if (state.key !== input.key) {
    return { state: { key: input.key }, offsetPx: 0 };
  }
  return {
    state,
    offsetPx: getSyncScrollOffset(
      input.overflowPx,
      input.sweepRatio,
      input.reducedMotion ?? false,
      input.config ?? DEFAULT_LYRIC_SCROLL_CONFIG,
    ),
  };
}

export function getStaticScrollTravelMs(
  overflowPx: number,
  config: LyricScrollConfig = DEFAULT_LYRIC_SCROLL_CONFIG,
): number {
  if (!isLyricOverflowing(overflowPx)) return 0;
  const speed = Math.max(1, config.staticSpeedPxPerSec);
  return Math.max(
    config.staticMinTravelMs,
    (overflowPx / speed) * 1000,
  );
}

export function getStaticScrollReturnMs(
  travelMs: number,
  config: LyricScrollConfig = DEFAULT_LYRIC_SCROLL_CONFIG,
): number {
  if (!Number.isFinite(travelMs) || travelMs <= 0) return 0;
  return Math.max(
    config.staticMinReturnMs,
    Math.min(config.staticMaxReturnMs, travelMs * 0.5),
  );
}

export function getStaticScrollCycleMs(
  overflowPx: number,
  config: LyricScrollConfig = DEFAULT_LYRIC_SCROLL_CONFIG,
): number {
  const travelMs = getStaticScrollTravelMs(overflowPx, config);
  if (travelMs <= 0) return 0;
  return (
    config.staticStartPauseMs +
    travelMs +
    config.staticEndPauseMs +
    getStaticScrollReturnMs(travelMs, config)
  );
}

/**
 * Looping static scroll timeline:
 * pause at start -> pan 0 to -overflowPx -> pause at end -> smoothly return to
 * 0 (next cycle's start pause follows).
 */
export function getStaticScrollOffset(
  overflowPx: number,
  elapsedMs: number,
  reducedMotion = false,
  config: LyricScrollConfig = DEFAULT_LYRIC_SCROLL_CONFIG,
): number {
  if (
    reducedMotion ||
    !isLyricOverflowing(overflowPx) ||
    !Number.isFinite(elapsedMs)
  ) {
    return 0;
  }
  const cycleMs = getStaticScrollCycleMs(overflowPx, config);
  if (cycleMs <= 0) return 0;
  const travelMs = getStaticScrollTravelMs(overflowPx, config);
  const returnMs = getStaticScrollReturnMs(travelMs, config);
  let phase = elapsedMs % cycleMs;
  if (phase < 0) phase += cycleMs;

  if (phase < config.staticStartPauseMs) return 0;
  phase -= config.staticStartPauseMs;

  if (phase < travelMs) {
    return -overflowPx * easeInOutCubic(phase / travelMs);
  }
  phase -= travelMs;

  if (phase < config.staticEndPauseMs) return -overflowPx;
  phase -= config.staticEndPauseMs;

  if (phase < returnMs) {
    return -overflowPx * (1 - easeInOutCubic(phase / returnMs));
  }
  return 0;
}

export function createStaticLyricScrollState(
  key = '',
): StaticLyricScrollState {
  return { key, overflowPx: 0, elapsedMs: 0 };
}

/**
 * Per-line timer state. Text/key or overflow changes reset the timeline to
 * 0ms; reduced-motion or non-overflowing lines stay parked at 0.
 */
export function advanceStaticLyricScrollState(
  state: StaticLyricScrollState,
  input: AdvanceStaticLyricScrollInput,
): StaticLyricScrollState {
  const overflowPx = Number.isFinite(input.overflowPx)
    ? Math.max(0, input.overflowPx)
    : 0;
  if (state.key !== input.key || state.overflowPx !== overflowPx) {
    return { key: input.key, overflowPx, elapsedMs: 0 };
  }
  if (input.reducedMotion || !isLyricOverflowing(overflowPx)) {
    return state.elapsedMs === 0 ? state : { ...state, elapsedMs: 0 };
  }
  const deltaMs =
    Number.isFinite(input.deltaMs) && input.deltaMs > 0 ? input.deltaMs : 0;
  const cycleMs = getStaticScrollCycleMs(
    overflowPx,
    input.config ?? DEFAULT_LYRIC_SCROLL_CONFIG,
  );
  if (cycleMs <= 0) return { ...state, elapsedMs: 0 };
  const elapsedMs = (state.elapsedMs + deltaMs) % cycleMs;
  if (elapsedMs === state.elapsedMs) return state;
  return { ...state, elapsedMs };
}
