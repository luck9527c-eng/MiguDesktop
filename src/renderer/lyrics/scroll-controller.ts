import {
  DEFAULT_LYRIC_SCROLL_CONFIG,
  advanceSyncLyricScrollState,
  advanceStaticLyricScrollState,
  computeOverflowPx,
  createSyncLyricScrollState,
  createStaticLyricScrollState,
  getStaticScrollCycleMs,
  getStaticScrollOffset,
  getStaticScrollTravelMs,
  isLyricOverflowing,
  type SyncLyricScrollState,
  type StaticLyricScrollState,
} from '../../shared/lyric-scroll';

export interface ScrollElements {
  card?: HTMLElement | null;
  currentLine: HTMLElement;
  currentText: HTMLElement;
  nextLine: HTMLElement;
  nextText: HTMLElement;
}

export interface ReducedMotionQueryLike {
  readonly matches: boolean;
  addEventListener?(
    type: 'change',
    listener: (event: { matches: boolean }) => void,
  ): void;
  removeEventListener?(
    type: 'change',
    listener: (event: { matches: boolean }) => void,
  ): void;
  addListener?(listener: (event: { matches: boolean }) => void): void;
  removeListener?(listener: (event: { matches: boolean }) => void): void;
}

export interface ResizeObserverLike {
  observe(target: Element): void;
  disconnect(): void;
}

export interface ResizeTargetLike {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void;
}

export interface ScrollControllerOptions {
  elements: ScrollElements;
  /** Called when ResizeObserver, resize or reduced-motion state requests a frame. */
  onNeedsRefresh?: () => void;
  resizeObserverFactory?: (callback: () => void) => ResizeObserverLike | null;
  resizeTarget?: ResizeTargetLike | null;
  matchMedia?: ((query: string) => ReducedMotionQueryLike | null) | null;
}

export interface ScrollFrameInput {
  now: number;
  currentKey: string;
  nextKey: string;
  currentSyncActive: boolean;
  sweepRatio: number;
  pauseStaticScroll?: boolean;
}

export interface ScrollController {
  update(input: ScrollFrameInput): void;
  markDirty(): void;
  resetCurrent(): void;
  resetNext(): void;
  isAnyOverflowing(): boolean;
  isReducedMotion(): boolean;
  getNextWakeDelayMs(): number | null;
  dispose(): void;
}

function getStaticLineWakeDelayMs(
  overflowPx: number,
  elapsedMs: number,
  reducedMotion: boolean,
): number | null {
  if (reducedMotion || !isLyricOverflowing(overflowPx)) return null;
  const config = DEFAULT_LYRIC_SCROLL_CONFIG;
  const cycleMs = getStaticScrollCycleMs(overflowPx, config);
  if (cycleMs <= 0) return null;
  const travelMs = getStaticScrollTravelMs(overflowPx, config);
  let phase = elapsedMs % cycleMs;
  if (phase < 0) phase += cycleMs;

  if (phase < config.staticStartPauseMs) {
    return Math.max(1, Math.ceil(config.staticStartPauseMs - phase));
  }
  phase -= config.staticStartPauseMs;

  if (phase < travelMs) return 0;
  phase -= travelMs;

  if (phase < config.staticEndPauseMs) {
    return Math.max(1, Math.ceil(config.staticEndPauseMs - phase));
  }
  return 0;
}

function computeStaticDeltaMs(
  rawDelta: number,
  pauseRemainingMs: number | null,
): number {
  if (!Number.isFinite(rawDelta) || rawDelta <= 0) return 0;
  const cap =
    pauseRemainingMs !== null && pauseRemainingMs > 0
      ? Math.max(120, pauseRemainingMs + 16)
      : 120;
  return Math.min(cap, rawDelta);
}

export function createScrollController(
  options: ScrollControllerOptions,
): ScrollController {
  const { elements } = options;
  let currentOverflowPx = 0;
  let nextOverflowPx = 0;
  let currentOverflowing = false;
  let nextOverflowing = false;
  let currentOffsetValue = '0px';
  let nextOffsetValue = '0px';
  let metricsDirty = true;
  let reducedMotion = false;
  let lastUpdateNow: number | null = null;
  let lastCurrentSyncActive = false;
  let lastStaticScrollPaused = false;
  let disposed = false;
  let currentSyncState: SyncLyricScrollState = createSyncLyricScrollState();
  let currentStaticState: StaticLyricScrollState =
    createStaticLyricScrollState();
  let nextStaticState: StaticLyricScrollState = createStaticLyricScrollState();

  const writeOffset = (
    which: 'current' | 'next',
    element: HTMLElement,
    offsetPx: number,
  ): void => {
    const value = `${Math.round(offsetPx * 100) / 100}px`;
    if (which === 'current') {
      if (value === currentOffsetValue) return;
      currentOffsetValue = value;
    } else {
      if (value === nextOffsetValue) return;
      nextOffsetValue = value;
    }
    element.style.setProperty('--scroll-x', value);
  };

  const measureLine = (line: HTMLElement, text: HTMLElement): number => {
    if (line.hidden || line.clientWidth <= 0) return 0;
    const textWidth = Math.max(text.scrollWidth, text.offsetWidth);
    return computeOverflowPx(textWidth, line.clientWidth);
  };

  const applyOverflowClass = (): void => {
    const current = isLyricOverflowing(currentOverflowPx);
    if (current !== currentOverflowing) {
      currentOverflowing = current;
      elements.currentLine.classList.toggle('is-overflowing', current);
    }
    const next = isLyricOverflowing(nextOverflowPx);
    if (next !== nextOverflowing) {
      nextOverflowing = next;
      elements.nextLine.classList.toggle('is-overflowing', next);
    }
  };

  const measureMetrics = (): void => {
    currentOverflowPx = measureLine(elements.currentLine, elements.currentText);
    nextOverflowPx = measureLine(elements.nextLine, elements.nextText);
    applyOverflowClass();
    if (!isLyricOverflowing(currentOverflowPx)) {
      writeOffset('current', elements.currentText, 0);
    }
    if (!isLyricOverflowing(nextOverflowPx)) {
      writeOffset('next', elements.nextText, 0);
    }
    metricsDirty = false;
  };

  const handleExternalRefresh = (): void => {
    if (disposed) return;
    metricsDirty = true;
    options.onNeedsRefresh?.();
  };

  let resizeObserver: ResizeObserverLike | null = null;
  const observerFactory =
    options.resizeObserverFactory ??
    (typeof ResizeObserver === 'function'
      ? (callback: () => void): ResizeObserverLike =>
          new ResizeObserver(() => callback())
      : null);
  if (observerFactory) {
    resizeObserver = observerFactory(handleExternalRefresh);
    if (resizeObserver) {
      if (elements.card) resizeObserver.observe(elements.card);
      resizeObserver.observe(elements.currentLine);
      resizeObserver.observe(elements.nextLine);
    }
  }

  const resizeTarget =
    options.resizeTarget !== undefined
      ? options.resizeTarget
      : typeof window !== 'undefined'
        ? (window as unknown as ResizeTargetLike)
        : null;
  resizeTarget?.addEventListener('resize', handleExternalRefresh);

  const matchMediaFunction =
    options.matchMedia !== undefined
      ? options.matchMedia
      : typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function'
        ? window.matchMedia.bind(window)
        : null;
  const motionQuery = matchMediaFunction
    ? matchMediaFunction('(prefers-reduced-motion: reduce)')
    : null;
  reducedMotion = motionQuery?.matches === true;
  const handleMotionChange = (event: { matches: boolean }): void => {
    if (disposed) return;
    reducedMotion = event.matches === true;
    if (reducedMotion) {
      resetCurrent();
      resetNext();
    }
    options.onNeedsRefresh?.();
  };
  if (motionQuery?.addEventListener) {
    motionQuery.addEventListener('change', handleMotionChange);
  } else {
    motionQuery?.addListener?.(handleMotionChange);
  }

  function resetCurrent(): void {
    currentSyncState = createSyncLyricScrollState();
    currentStaticState = createStaticLyricScrollState();
    lastCurrentSyncActive = false;
    writeOffset('current', elements.currentText, 0);
    metricsDirty = true;
  }

  function resetNext(): void {
    nextStaticState = createStaticLyricScrollState();
    writeOffset('next', elements.nextText, 0);
    metricsDirty = true;
  }

  function markDirty(): void {
    metricsDirty = true;
  }

  function update(input: ScrollFrameInput): void {
    if (disposed) return;
    if (metricsDirty) measureMetrics();

    const rawDelta =
      lastUpdateNow === null ? 0 : input.now - lastUpdateNow;
    lastUpdateNow = input.now;
    lastCurrentSyncActive = input.currentSyncActive;
    const pauseStatic = input.pauseStaticScroll === true;
    lastStaticScrollPaused = pauseStatic;

    if (input.currentSyncActive) {
      if (isLyricOverflowing(currentOverflowPx) && !reducedMotion) {
        const result = advanceSyncLyricScrollState(currentSyncState, {
          key: input.currentKey,
          overflowPx: currentOverflowPx,
          sweepRatio: input.sweepRatio,
          reducedMotion: false,
        });
        currentSyncState = result.state;
        writeOffset('current', elements.currentText, result.offsetPx);
      } else {
        currentSyncState = createSyncLyricScrollState();
        writeOffset('current', elements.currentText, 0);
      }
    } else if (pauseStatic) {
      currentSyncState = createSyncLyricScrollState();
      currentStaticState = createStaticLyricScrollState(input.currentKey);
      writeOffset('current', elements.currentText, 0);
    } else {
      currentSyncState = createSyncLyricScrollState();
      const currentPauseRemaining = getStaticLineWakeDelayMs(
        currentOverflowPx,
        currentStaticState.elapsedMs,
        reducedMotion,
      );
      const currentDeltaMs = computeStaticDeltaMs(
        rawDelta,
        currentPauseRemaining,
      );
      currentStaticState = advanceStaticLyricScrollState(currentStaticState, {
        key: input.currentKey,
        overflowPx: currentOverflowPx,
        deltaMs: currentDeltaMs,
        reducedMotion,
      });
      writeOffset(
        'current',
        elements.currentText,
        getStaticScrollOffset(
          currentOverflowPx,
          currentStaticState.elapsedMs,
          reducedMotion,
        ),
      );
    }

    if (pauseStatic) {
      nextStaticState = createStaticLyricScrollState(input.nextKey);
      writeOffset('next', elements.nextText, 0);
    } else {
      const nextPauseRemaining = getStaticLineWakeDelayMs(
        nextOverflowPx,
        nextStaticState.elapsedMs,
        reducedMotion,
      );
      const nextDeltaMs = computeStaticDeltaMs(rawDelta, nextPauseRemaining);
      nextStaticState = advanceStaticLyricScrollState(nextStaticState, {
        key: input.nextKey,
        overflowPx: nextOverflowPx,
        deltaMs: nextDeltaMs,
        reducedMotion,
      });
      writeOffset(
        'next',
        elements.nextText,
        getStaticScrollOffset(
          nextOverflowPx,
          nextStaticState.elapsedMs,
          reducedMotion,
        ),
      );
    }
  }

  function getNextWakeDelayMs(): number | null {
    if (disposed || reducedMotion || lastStaticScrollPaused) return null;
    const currentDelay = lastCurrentSyncActive
      ? null
      : getStaticLineWakeDelayMs(
          currentOverflowPx,
          currentStaticState.elapsedMs,
          reducedMotion,
        );
    const nextDelay = getStaticLineWakeDelayMs(
      nextOverflowPx,
      nextStaticState.elapsedMs,
      reducedMotion,
    );
    if (currentDelay === 0 || nextDelay === 0) return 0;
    if (currentDelay !== null && nextDelay !== null) {
      return Math.min(currentDelay, nextDelay);
    }
    return currentDelay ?? nextDelay;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    resizeObserver?.disconnect();
    resizeObserver = null;
    resizeTarget?.removeEventListener('resize', handleExternalRefresh);
    if (motionQuery?.removeEventListener) {
      motionQuery.removeEventListener('change', handleMotionChange);
    } else {
      motionQuery?.removeListener?.(handleMotionChange);
    }
  }

  return {
    update,
    markDirty,
    resetCurrent,
    resetNext,
    isAnyOverflowing: () =>
      isLyricOverflowing(currentOverflowPx) ||
      isLyricOverflowing(nextOverflowPx),
    isReducedMotion: () => reducedMotion,
    getNextWakeDelayMs,
    dispose,
  };
}
