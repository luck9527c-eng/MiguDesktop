import { describe, expect, it, vi } from 'vitest';
import type { LyricsApi } from '../src/shared/ipc';
import {
  createDragController,
  type DragWindowTarget,
} from '../src/renderer/lyrics/drag-controller';
import {
  createScrollController,
  type ReducedMotionQueryLike,
  type ResizeObserverLike,
  type ResizeTargetLike,
} from '../src/renderer/lyrics/scroll-controller';
import {
  createTaskbarHoverController,
  type EventTargetLike,
} from '../src/renderer/lyrics/taskbar-hover';

function createEventTargetMock(): EventTargetLike & {
  dispatch(type: string, event?: unknown): void;
  count(type: string): number;
} {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  return {
    addEventListener: vi.fn(
      (type: string, listener: EventListenerOrEventListenerObject) => {
        const set = listeners.get(type) ?? new Set();
        set.add(listener);
        listeners.set(type, set);
      },
    ),
    removeEventListener: vi.fn(
      (type: string, listener: EventListenerOrEventListenerObject) => {
        listeners.get(type)?.delete(listener);
      },
    ),
    dispatch(type: string, event: unknown = {}): void {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        if (typeof listener === 'function') listener(event as Event);
        else listener.handleEvent(event as Event);
      }
    },
    count(type: string): number {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function createFrameQueue(): {
  requestAnimationFrame: ReturnType<typeof vi.fn>;
  cancelAnimationFrame: ReturnType<typeof vi.fn>;
  flush(): void;
  pending(): number;
} {
  let nextId = 1;
  const frames = new Map<number, FrameRequestCallback>();
  return {
    requestAnimationFrame: vi.fn((callback: FrameRequestCallback) => {
      const id = nextId++;
      frames.set(id, callback);
      return id;
    }),
    cancelAnimationFrame: vi.fn((handle: number) => {
      frames.delete(handle);
    }),
    flush(): void {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback(16);
    },
    pending: () => frames.size,
  };
}

describe('lyrics drag controller', () => {
  function setup(options: { locked?: boolean } = {}) {
    const target = createEventTargetMock();
    const card = {
      addEventListener: target.addEventListener,
      removeEventListener: target.removeEventListener,
      classList: {
        add: vi.fn(),
        remove: vi.fn(),
      },
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      hasPointerCapture: vi.fn(() => true),
    } as unknown as HTMLElement;
    const windowTarget = createEventTargetMock();
    const frames = createFrameQueue();
    const api = {
      startDrag: vi.fn(),
      dragMove: vi.fn(),
      endDrag: vi.fn(),
    } as unknown as Pick<LyricsApi, 'startDrag' | 'dragMove' | 'endDrag'>;
    const onDragStarted = vi.fn();
    const onDragFinished = vi.fn();
    let locked = options.locked === true;
    const controller = createDragController({
      card,
      api,
      isLocked: () => locked,
      onDragStarted,
      onDragFinished,
      requestAnimationFrame: frames.requestAnimationFrame,
      cancelAnimationFrame: frames.cancelAnimationFrame,
      windowTarget: windowTarget as unknown as DragWindowTarget,
    });
    const pointer = (
      type: string,
      overrides: Partial<{
        pointerId: number;
        pointerType: string;
        button: number;
        buttons: number;
        clientX: number;
        clientY: number;
        target: unknown;
      }> = {},
      eventTarget = target,
    ): PointerEvent => {
      const event = {
        pointerId: 1,
        pointerType: 'mouse',
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        clientX: 10,
        clientY: 20,
        target: { closest: () => null },
        ...overrides,
      } as unknown as PointerEvent;
      eventTarget.dispatch(type, event);
      return event;
    };
    return {
      card,
      target,
      windowTarget,
      frames,
      api,
      controller,
      pointer,
      onDragStarted,
      onDragFinished,
      setLocked: (value: boolean) => {
        locked = value;
      },
    };
  }

  it('coalesces pointermove into at most one dragMove IPC per animation frame', () => {
    const ctx = setup();
    ctx.pointer('pointerdown');
    expect(ctx.api.startDrag).toHaveBeenCalledTimes(1);
    expect(ctx.onDragStarted).toHaveBeenCalledTimes(1);
    expect(ctx.controller.isDragging()).toBe(true);
    expect(ctx.controller.hasMoved()).toBe(false);

    // 0px pointermove does not schedule dragMove or mark as moved.
    ctx.pointer('pointermove', { clientX: 10, clientY: 20 });
    expect(ctx.frames.requestAnimationFrame).not.toHaveBeenCalled();
    expect(ctx.controller.hasMoved()).toBe(false);

    ctx.pointer('pointermove', { clientX: 15, clientY: 20 });
    ctx.pointer('pointermove', { clientX: 18, clientY: 20 });
    ctx.pointer('pointermove', { clientX: 22, clientY: 20 });
    expect(ctx.controller.hasMoved()).toBe(true);
    expect(ctx.frames.requestAnimationFrame).toHaveBeenCalledTimes(1);
    expect(ctx.frames.pending()).toBe(1);
    expect(ctx.api.dragMove).not.toHaveBeenCalled();

    ctx.frames.flush();
    expect(ctx.api.dragMove).toHaveBeenCalledTimes(1);

    ctx.pointer('pointermove', { clientX: 30, clientY: 20 });
    expect(ctx.frames.requestAnimationFrame).toHaveBeenCalledTimes(2);
    ctx.frames.flush();
    expect(ctx.api.dragMove).toHaveBeenCalledTimes(2);
  });

  it('finishes drag immediately when mouse pointermove reports left button released', () => {
    const ctx = setup();
    ctx.pointer('pointerdown');
    const releasedMove = ctx.pointer('pointermove', {
      pointerType: 'mouse',
      buttons: 0,
      clientX: 40,
      clientY: 20,
    });
    expect(ctx.controller.isDragging()).toBe(false);
    expect(ctx.api.dragMove).not.toHaveBeenCalled();
    expect(ctx.api.endDrag).toHaveBeenCalledTimes(1);
    expect(ctx.onDragFinished).toHaveBeenCalledWith(releasedMove);
  });

  it('cancels a pending move frame on finishDrag and notifies with the pointer event', () => {
    const ctx = setup();
    ctx.pointer('pointerdown');
    ctx.pointer('pointermove', { clientX: 25, clientY: 20 });
    const pendingId = ctx.frames.requestAnimationFrame.mock.results[0]?.value;
    const upEvent = ctx.pointer('pointerup', { pointerId: 1 });
    expect(ctx.frames.cancelAnimationFrame).toHaveBeenCalledWith(pendingId);
    expect(ctx.frames.pending()).toBe(0);
    ctx.frames.flush();
    expect(ctx.api.dragMove).not.toHaveBeenCalled();
    expect(ctx.api.endDrag).toHaveBeenCalledTimes(1);
    expect(ctx.card.classList.remove).toHaveBeenCalledWith('is-dragging');
    expect(ctx.card.releasePointerCapture).toHaveBeenCalledWith(1);
    expect(ctx.onDragFinished).toHaveBeenCalledWith(upEvent);
    expect(ctx.controller.isDragging()).toBe(false);

    // A mismatched pointer id does not end the active drag.
    ctx.pointer('pointerdown', { pointerId: 2 });
    ctx.controller.finishDrag(
      { pointerId: 99 } as unknown as PointerEvent,
    );
    expect(ctx.controller.isDragging()).toBe(true);
    ctx.windowTarget.dispatch('blur');
    expect(ctx.controller.isDragging()).toBe(false);
    expect(ctx.api.endDrag).toHaveBeenCalledTimes(2);
    expect(ctx.onDragFinished).toHaveBeenLastCalledWith(undefined);
  });

  it('ignores toolbar clicks, locked mode, non-left buttons, and cleans up on dispose', () => {
    const ctx = setup();
    ctx.pointer('pointerdown', {
      target: { closest: () => ({ tagName: 'BUTTON' }) },
    });
    expect(ctx.api.startDrag).not.toHaveBeenCalled();
    ctx.pointer('pointerdown', { button: 2 });
    expect(ctx.api.startDrag).not.toHaveBeenCalled();
    ctx.setLocked(true);
    ctx.pointer('pointerdown');
    expect(ctx.api.startDrag).not.toHaveBeenCalled();

    ctx.setLocked(false);
    ctx.pointer('pointerdown');
    ctx.pointer('pointermove', { clientX: 25, clientY: 20 });
    expect(ctx.frames.pending()).toBe(1);
    ctx.controller.dispose();
    expect(ctx.api.endDrag).toHaveBeenCalledTimes(1);
    expect(ctx.frames.pending()).toBe(0);
    expect(ctx.target.count('pointerdown')).toBe(0);
    expect(ctx.windowTarget.count('blur')).toBe(0);
    ctx.pointer('pointerdown');
    expect(ctx.api.startDrag).toHaveBeenCalledTimes(1);
  });
});

describe('lyrics taskbar hover controller', () => {
  function setup(initial: { surface?: 'taskbar' | 'floating'; locked?: boolean } = {}) {
    const windowTarget = createEventTargetMock();
    const documentTarget = createEventTargetMock();
    const rect = {
      left: 100,
      top: 50,
      right: 300,
      bottom: 90,
      width: 200,
      height: 40,
    };
    const getBoundingClientRect = vi.fn(
      () => ({ ...rect }) as unknown as DOMRect,
    );
    const classList = { toggle: vi.fn() };
    const card = {
      classList,
      getBoundingClientRect,
    } as unknown as HTMLElement;
    const setMouseThrough = vi.fn();
    const onLayoutChanged = vi.fn();
    let surface = initial.surface ?? 'taskbar';
    let locked = initial.locked ?? false;
    let dragging = false;
    let observerCallback: (() => void) | null = null;
    const observe = vi.fn();
    const disconnect = vi.fn();
    const controller = createTaskbarHoverController({
      card,
      api: { setMouseThrough },
      getSurface: () => surface,
      isLocked: () => locked,
      isDragging: () => dragging,
      onLayoutChanged,
      windowTarget: windowTarget as unknown as EventTargetLike,
      documentTarget: documentTarget as unknown as EventTargetLike,
      resizeObserverFactory: (callback) => {
        observerCallback = callback;
        return { observe, disconnect };
      },
    });
    return {
      controller,
      windowTarget,
      documentTarget,
      getBoundingClientRect,
      classList,
      setMouseThrough,
      onLayoutChanged,
      rect,
      observe,
      disconnect,
      triggerObserver: () => observerCallback?.(),
      setState: (next: {
        surface?: 'taskbar' | 'floating';
        locked?: boolean;
        dragging?: boolean;
      }) => {
        if (next.surface !== undefined) surface = next.surface;
        if (next.locked !== undefined) locked = next.locked;
        if (next.dragging !== undefined) dragging = next.dragging;
      },
    };
  }

  it('caches the card rect across mousemove events and dedupes setMouseThrough', () => {
    const ctx = setup();
    ctx.windowTarget.dispatch('mousemove', { clientX: 150, clientY: 60 });
    expect(ctx.getBoundingClientRect).toHaveBeenCalledTimes(1);
    expect(ctx.classList.toggle).toHaveBeenCalledWith('is-hovered', true);
    expect(ctx.setMouseThrough).toHaveBeenLastCalledWith(false);

    // The is-hovered toggle invalidates once; subsequent moves reuse the cache.
    ctx.windowTarget.dispatch('mousemove', { clientX: 160, clientY: 70 });
    expect(ctx.getBoundingClientRect).toHaveBeenCalledTimes(2);
    expect(ctx.setMouseThrough).toHaveBeenCalledTimes(1);
    ctx.windowTarget.dispatch('mousemove', { clientX: 170, clientY: 75 });
    expect(ctx.getBoundingClientRect).toHaveBeenCalledTimes(2);
    expect(ctx.setMouseThrough).toHaveBeenCalledTimes(1);

    // Leaving the card toggles hover and invalidates the cached rect.
    ctx.windowTarget.dispatch('mousemove', { clientX: 500, clientY: 70 });
    expect(ctx.getBoundingClientRect).toHaveBeenCalledTimes(2);
    expect(ctx.classList.toggle).toHaveBeenLastCalledWith('is-hovered', false);
    expect(ctx.setMouseThrough).toHaveBeenLastCalledWith(true);
    ctx.windowTarget.dispatch('mousemove', { clientX: 500, clientY: 70 });
    expect(ctx.getBoundingClientRect).toHaveBeenCalledTimes(3);
    expect(ctx.setMouseThrough).toHaveBeenCalledTimes(2);

    ctx.documentTarget.dispatch('mouseleave');
    expect(ctx.setMouseThrough).toHaveBeenCalledTimes(2);
  });

  it('invalidates the cached rect on resize/ResizeObserver and after drag end', () => {
    const ctx = setup();
    ctx.windowTarget.dispatch('mousemove', { clientX: 150, clientY: 60 });
    expect(ctx.getBoundingClientRect).toHaveBeenCalledTimes(1);
    ctx.triggerObserver();
    expect(ctx.onLayoutChanged).toHaveBeenCalled();
    ctx.windowTarget.dispatch('mousemove', { clientX: 150, clientY: 60 });
    expect(ctx.getBoundingClientRect).toHaveBeenCalledTimes(2);
    ctx.windowTarget.dispatch('resize');
    ctx.windowTarget.dispatch('mousemove', { clientX: 150, clientY: 60 });
    expect(ctx.getBoundingClientRect).toHaveBeenCalledTimes(3);

    // During a drag hover is forced without hit-testing; drag end recomputes
    // from the pointer coordinates using a fresh rect.
    ctx.setState({ dragging: true });
    ctx.windowTarget.dispatch('mousemove', { clientX: 0, clientY: 0 });
    expect(ctx.classList.toggle).toHaveBeenLastCalledWith('is-hovered', true);
    ctx.setState({ dragging: false });
    ctx.controller.syncMode({ clientX: 500, clientY: 500 });
    expect(ctx.classList.toggle).toHaveBeenLastCalledWith('is-hovered', false);
    expect(ctx.getBoundingClientRect).toHaveBeenCalledTimes(4);
    expect(ctx.setMouseThrough).toHaveBeenLastCalledWith(true);
  });

  it('syncs mode/locked state, resets dedupe state, and disposes listeners', () => {
    const ctx = setup();
    ctx.controller.syncMode();
    expect(ctx.setMouseThrough).toHaveBeenCalledWith(true);
    ctx.controller.syncMode();
    expect(ctx.setMouseThrough).toHaveBeenCalledTimes(1);

    ctx.controller.setHovered(true);
    expect(ctx.setMouseThrough).toHaveBeenLastCalledWith(false);
    ctx.controller.setHovered(true);
    expect(ctx.setMouseThrough).toHaveBeenCalledTimes(2);

    // Entering locked mode clears hover and lets the main process own
    // pass-through state; unlocking pushes the deduped value again.
    ctx.setState({ locked: true });
    ctx.controller.syncMode();
    const callsWhileLocked = ctx.setMouseThrough.mock.calls.length;
    expect(ctx.classList.toggle).toHaveBeenLastCalledWith('is-hovered', false);
    ctx.setState({ locked: false });
    ctx.controller.syncMode();
    expect(ctx.setMouseThrough).toHaveBeenCalledTimes(callsWhileLocked + 1);
    expect(ctx.setMouseThrough).toHaveBeenLastCalledWith(true);

    // Leaving taskbar mode clears hover without pushing mouse-through.
    ctx.setState({ locked: false, surface: 'floating' });
    ctx.controller.setHovered(true);
    const callsBeforeFloating = ctx.setMouseThrough.mock.calls.length;
    ctx.controller.syncMode();
    expect(ctx.setMouseThrough).toHaveBeenCalledTimes(callsBeforeFloating);

    ctx.controller.dispose();
    expect(ctx.disconnect).toHaveBeenCalled();
    expect(ctx.windowTarget.count('mousemove')).toBe(0);
    expect(ctx.windowTarget.count('resize')).toBe(0);
    expect(ctx.documentTarget.count('mouseleave')).toBe(0);
  });

  it('supports reset(), invalidateMouseThrough(), and forced syncMode reconciliation', () => {
    const ctx = setup();
    ctx.windowTarget.dispatch('mousemove', { clientX: 150, clientY: 60 });
    expect(ctx.setMouseThrough).toHaveBeenCalledTimes(1);
    expect(ctx.setMouseThrough).toHaveBeenLastCalledWith(false);

    // reset() clears hovered, class, rect cache, and dedupe state.
    ctx.controller.reset();
    expect(ctx.classList.toggle).toHaveBeenLastCalledWith('is-hovered', false);
    ctx.controller.syncMode();
    expect(ctx.setMouseThrough).toHaveBeenCalledTimes(2);
    expect(ctx.setMouseThrough).toHaveBeenLastCalledWith(true);

    // Forced syncMode re-pushes even when value matches previous deduped value.
    ctx.controller.syncMode(true);
    expect(ctx.setMouseThrough).toHaveBeenCalledTimes(3);
    expect(ctx.setMouseThrough).toHaveBeenLastCalledWith(true);

    // invalidateMouseThrough() also forces next push.
    ctx.controller.invalidateMouseThrough();
    ctx.controller.syncMode({ clientX: 500, clientY: 500 });
    expect(ctx.setMouseThrough).toHaveBeenCalledTimes(4);
    expect(ctx.setMouseThrough).toHaveBeenLastCalledWith(true);
  });
});

function createScrollLine(initial: {
  hidden?: boolean;
  clientWidth?: number;
  textWidth?: number;
} = {}) {
  const line = {
    hidden: initial.hidden === true,
    clientWidth: initial.clientWidth ?? 200,
    classList: { toggle: vi.fn() },
  };
  const text = {
    scrollWidth: initial.textWidth ?? initial.clientWidth ?? 200,
    offsetWidth: initial.textWidth ?? initial.clientWidth ?? 200,
    style: { setProperty: vi.fn() },
  };
  return {
    line: line as unknown as HTMLElement,
    text: text as unknown as HTMLElement,
    lineMock: line,
    textMock: text,
  };
}

function createMotionQuery(initial = false): ReducedMotionQueryLike & {
  setMatches(value: boolean): void;
} {
  let listener: ((event: { matches: boolean }) => void) | null = null;
  const query = {
    matches: initial,
    addEventListener: vi.fn(
      (_type: 'change', callback: (event: { matches: boolean }) => void) => {
        listener = callback;
      },
    ),
    removeEventListener: vi.fn(
      (_type: 'change', callback: (event: { matches: boolean }) => void) => {
        if (listener === callback) listener = null;
      },
    ),
    setMatches(value: boolean): void {
      query.matches = value;
      listener?.({ matches: value });
    },
  };
  return query;
}

function createScrollControllerSetup(initial: {
  current?: Parameters<typeof createScrollLine>[0];
  next?: Parameters<typeof createScrollLine>[0];
  reducedMotion?: boolean;
} = {}) {
  const current = createScrollLine(initial.current);
  const next = createScrollLine(
    initial.next ?? { hidden: true, clientWidth: 0, textWidth: 0 },
  );
  const resizeTarget = createEventTargetMock();
  const motionQuery = createMotionQuery(initial.reducedMotion === true);
  let observerCallback: (() => void) | null = null;
  const observe = vi.fn();
  const disconnect = vi.fn();
  const onNeedsRefresh = vi.fn();
  const controller = createScrollController({
    elements: {
      card: {} as HTMLElement,
      currentLine: current.line,
      currentText: current.text,
      nextLine: next.line,
      nextText: next.text,
    },
    onNeedsRefresh,
    resizeObserverFactory: (callback) => {
      observerCallback = callback;
      return { observe, disconnect };
    },
    resizeTarget: resizeTarget as unknown as ResizeTargetLike,
    matchMedia: () => motionQuery,
  });
  return {
    controller,
    current,
    next,
    resizeTarget,
    motionQuery,
    observe,
    disconnect,
    onNeedsRefresh,
    triggerObserver: () => observerCallback?.(),
  };
}

describe('lyrics scroll controller', () => {
  it('skips redundant scroll-x/class writes during static pauses and for hidden next lines', () => {
    const ctx = createScrollControllerSetup({
      current: { clientWidth: 200, textWidth: 400 },
    });
    const call = (step: number) =>
      ctx.controller.update({
        now: step * 100,
        currentKey: 'static|line-a',
        nextKey: 'next|line-next',
        currentSyncActive: false,
        sweepRatio: 0,
      });
    ctx.controller.resetCurrent();
    ctx.controller.resetNext();
    call(0);
    expect(ctx.current.lineMock.classList.toggle).toHaveBeenCalledTimes(1);
    expect(ctx.current.lineMock.classList.toggle).toHaveBeenCalledWith(
      'is-overflowing',
      true,
    );
    expect(ctx.current.textMock.style.setProperty).not.toHaveBeenCalled();
    expect(ctx.next.textMock.style.setProperty).not.toHaveBeenCalled();
    expect(ctx.next.lineMock.classList.toggle).not.toHaveBeenCalled();
    expect(ctx.controller.isAnyOverflowing()).toBe(true);

    for (let step = 1; step <= 11; step += 1) call(step);
    expect(ctx.current.textMock.style.setProperty).not.toHaveBeenCalled();
    expect(ctx.current.lineMock.classList.toggle).toHaveBeenCalledTimes(1);

    call(12);
    call(13);
    expect(ctx.current.textMock.style.setProperty).toHaveBeenCalled();
    const writesAfterPanStart =
      ctx.current.textMock.style.setProperty.mock.calls.length;
    for (let step = 14; step <= 64; step += 1) call(step);
    const writesAtEndHold =
      ctx.current.textMock.style.setProperty.mock.calls.length;
    expect(writesAtEndHold).toBeGreaterThan(writesAfterPanStart);
    // End hold keeps the same -overflow value; no DOM writes occur.
    for (let step = 65; step <= 70; step += 1) call(step);
    expect(ctx.current.textMock.style.setProperty).toHaveBeenCalledTimes(
      writesAtEndHold,
    );
    expect(ctx.next.textMock.style.setProperty).not.toHaveBeenCalled();

    ctx.controller.resetCurrent();
    expect(ctx.current.textMock.style.setProperty).toHaveBeenLastCalledWith(
      '--scroll-x',
      '0px',
    );
    const writesAfterReset =
      ctx.current.textMock.style.setProperty.mock.calls.length;
    ctx.controller.resetCurrent();
    expect(ctx.current.textMock.style.setProperty).toHaveBeenCalledTimes(
      writesAfterReset,
    );
  });

  it('skips DOM writes during sync take start/end holds and identical frames', () => {
    const ctx = createScrollControllerSetup({
      current: { clientWidth: 200, textWidth: 400 },
    });
    ctx.controller.resetCurrent();
    const frame = (now: number, sweepRatio: number) =>
      ctx.controller.update({
        now,
        currentKey: 'sync|line-a',
        nextKey: 'next|line-next',
        currentSyncActive: true,
        sweepRatio,
      });
    frame(0, 0);
    frame(16, 0.05);
    frame(32, 0.15);
    expect(ctx.current.textMock.style.setProperty).not.toHaveBeenCalled();
    frame(48, 0.5);
    expect(ctx.current.textMock.style.setProperty).toHaveBeenCalledTimes(1);
    frame(64, 0.5);
    expect(ctx.current.textMock.style.setProperty).toHaveBeenCalledTimes(1);
    frame(80, 0.95);
    const writesAtEndHold =
      ctx.current.textMock.style.setProperty.mock.calls.length;
    expect(writesAtEndHold).toBe(2);
    frame(96, 0.98);
    frame(112, 1);
    expect(ctx.current.textMock.style.setProperty).toHaveBeenCalledTimes(
      writesAtEndHold,
    );
    expect(ctx.current.textMock.style.setProperty).toHaveBeenLastCalledWith(
      '--scroll-x',
      '-200px',
    );
  });

  it('measures dirty changes, scrolls overflowing next lines, and handles reduced motion listeners', () => {
    const ctx = createScrollControllerSetup({
      current: { clientWidth: 200, textWidth: 200 },
      next: { hidden: false, clientWidth: 200, textWidth: 400 },
    });
    ctx.controller.resetCurrent();
    ctx.controller.resetNext();
    ctx.controller.update({
      now: 0,
      currentKey: 'static|short',
      nextKey: 'next|long',
      currentSyncActive: false,
      sweepRatio: 0,
    });
    expect(ctx.controller.isAnyOverflowing()).toBe(true);
    expect(ctx.next.lineMock.classList.toggle).toHaveBeenCalledWith(
      'is-overflowing',
      true,
    );
    for (let step = 1; step <= 14; step += 1) {
      ctx.controller.update({
        now: step * 100,
        currentKey: 'static|short',
        nextKey: 'next|long',
        currentSyncActive: false,
        sweepRatio: 0,
      });
    }
    expect(ctx.next.textMock.style.setProperty).toHaveBeenCalled();

    // Reduced motion change resets offsets/timers and requests a refresh.
    ctx.motionQuery.setMatches(true);
    expect(ctx.controller.isReducedMotion()).toBe(true);
    expect(ctx.onNeedsRefresh).toHaveBeenCalled();
    expect(ctx.next.textMock.style.setProperty).toHaveBeenLastCalledWith(
      '--scroll-x',
      '0px',
    );

    // Layout invalidation re-measures after the text/container width changes.
    ctx.current.textMock.scrollWidth = 600;
    ctx.current.textMock.offsetWidth = 600;
    ctx.controller.markDirty();
    ctx.controller.update({
      now: 2000,
      currentKey: 'static|long-now',
      nextKey: 'next|long',
      currentSyncActive: false,
      sweepRatio: 0,
    });
    expect(ctx.current.lineMock.classList.toggle).toHaveBeenLastCalledWith(
      'is-overflowing',
      true,
    );
    expect(ctx.controller.isAnyOverflowing()).toBe(true);
    ctx.triggerObserver();
    expect(ctx.onNeedsRefresh).toHaveBeenCalledTimes(2);
    ctx.resizeTarget.dispatch('resize');
    expect(ctx.onNeedsRefresh).toHaveBeenCalledTimes(3);

    ctx.controller.dispose();
    expect(ctx.disconnect).toHaveBeenCalled();
    expect(ctx.motionQuery.removeEventListener).toHaveBeenCalled();
    expect(ctx.resizeTarget.count('resize')).toBe(0);
    const setPropertyCalls =
      ctx.current.textMock.style.setProperty.mock.calls.length;
    ctx.controller.update({
      now: 5000,
      currentKey: 'static|long-now',
      nextKey: 'next|long',
      currentSyncActive: false,
      sweepRatio: 0,
    });
    expect(ctx.current.textMock.style.setProperty).toHaveBeenCalledTimes(
      setPropertyCalls,
    );
  });

  it('treats <=1px overflow as non-scrolling and honours initial reduced motion', () => {
    const ctx = createScrollControllerSetup({
      current: { clientWidth: 200, textWidth: 201 },
      reducedMotion: true,
    });
    ctx.controller.resetCurrent();
    ctx.controller.update({
      now: 0,
      currentKey: 'sync|line',
      nextKey: 'next|none',
      currentSyncActive: true,
      sweepRatio: 0.5,
    });
    expect(ctx.controller.isAnyOverflowing()).toBe(false);
    expect(ctx.current.lineMock.classList.toggle).not.toHaveBeenCalled();
    expect(ctx.current.textMock.style.setProperty).not.toHaveBeenCalled();
    expect(ctx.controller.isReducedMotion()).toBe(true);
    expect(ctx.controller.getNextWakeDelayMs()).toBeNull();
  });

  it('reports static pause wake delays, handles timer sleep jumps, and pauses when idle', () => {
    const ctx = createScrollControllerSetup({
      current: { clientWidth: 200, textWidth: 400 },
    });
    ctx.controller.resetCurrent();
    ctx.controller.update({
      now: 0,
      currentKey: 'static|long-line',
      nextKey: 'next|none',
      currentSyncActive: false,
      sweepRatio: 0,
    });
    // Start pause lasts 1200ms -> wake delay should allow sleeping instead of rAF.
    expect(ctx.controller.getNextWakeDelayMs()).toBe(1200);

    // Waking after 1205ms sleep advances smoothly into travel phase (wake delay 0).
    ctx.controller.update({
      now: 1205,
      currentKey: 'static|long-line',
      nextKey: 'next|none',
      currentSyncActive: false,
      sweepRatio: 0,
    });
    expect(ctx.controller.getNextWakeDelayMs()).toBe(0);

    // Idle mode pauses static scroll and returns null wake delay.
    ctx.controller.update({
      now: 1300,
      currentKey: 'static|idle',
      nextKey: 'next|none',
      currentSyncActive: false,
      sweepRatio: 0,
      pauseStaticScroll: true,
    });
    expect(ctx.controller.getNextWakeDelayMs()).toBeNull();
  });
});
