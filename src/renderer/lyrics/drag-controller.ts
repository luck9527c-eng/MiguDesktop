import type { LyricsApi } from '../../shared/ipc';

export interface DragWindowTarget {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void;
}

export interface DragControllerOptions {
  card: HTMLElement;
  api: Pick<LyricsApi, 'startDrag' | 'dragMove' | 'endDrag'>;
  isLocked: () => boolean;
  onDragStarted?: () => void;
  onDragFinished?: (event?: PointerEvent) => void;
  requestAnimationFrame?: (callback: FrameRequestCallback) => number;
  cancelAnimationFrame?: (handle: number) => void;
  windowTarget?: DragWindowTarget | null;
}

export interface DragController {
  isDragging(): boolean;
  hasMoved(): boolean;
  finishDrag(event?: PointerEvent): void;
  dispose(): void;
}

export function createDragController(
  options: DragControllerOptions,
): DragController {
  const { card, api } = options;
  let activePointerId: number | null = null;
  let hasMoved = false;
  let startClientX = 0;
  let startClientY = 0;
  let pendingMoveRaf: number | null = null;
  let disposed = false;

  const requestFrame =
    options.requestAnimationFrame ??
    ((callback: FrameRequestCallback): number =>
      window.requestAnimationFrame(callback));
  const cancelFrame =
    options.cancelAnimationFrame ??
    ((handle: number): void => window.cancelAnimationFrame(handle));

  const cancelPendingMove = (): void => {
    if (pendingMoveRaf === null) return;
    cancelFrame(pendingMoveRaf);
    pendingMoveRaf = null;
  };

  const scheduleMove = (): void => {
    if (pendingMoveRaf !== null) return;
    pendingMoveRaf = requestFrame(() => {
      pendingMoveRaf = null;
      if (disposed || activePointerId === null) return;
      api.dragMove();
    });
  };

  function finishDrag(event?: PointerEvent): void {
    if (activePointerId === null) return;
    if (event && event.pointerId !== activePointerId) return;
    const pointerId = activePointerId;
    activePointerId = null;
    hasMoved = false;
    cancelPendingMove();
    card.classList.remove('is-dragging');
    try {
      if (card.hasPointerCapture(pointerId)) {
        card.releasePointerCapture(pointerId);
      }
    } catch {
      // Ignore capture release errors if pointer capture already ended.
    }
    api.endDrag();
    options.onDragFinished?.(event);
  }

  const handlePointerDown = (event: PointerEvent): void => {
    if (disposed || activePointerId !== null) return;
    if (event.button !== 0 || options.isLocked()) return;
    const target = event.target as HTMLElement | null;
    if (
      target &&
      typeof target.closest === 'function' &&
      target.closest('.lyrics-toolbar, button')
    ) {
      return;
    }
    activePointerId = event.pointerId;
    hasMoved = false;
    startClientX = event.clientX;
    startClientY = event.clientY;
    card.classList.add('is-dragging');
    try {
      card.setPointerCapture(event.pointerId);
    } catch {
      // Ignore pointer capture failures if pointer already ended.
    }
    api.startDrag();
    options.onDragStarted?.();
  };

  const handlePointerMove = (event: PointerEvent): void => {
    if (
      disposed ||
      activePointerId === null ||
      event.pointerId !== activePointerId
    ) {
      return;
    }
    if (event.pointerType === 'mouse' && (event.buttons & 1) === 0) {
      finishDrag(event);
      return;
    }
    if (!hasMoved) {
      if (
        Number.isFinite(event.clientX) &&
        Number.isFinite(event.clientY) &&
        Number.isFinite(startClientX) &&
        Number.isFinite(startClientY) &&
        event.clientX === startClientX &&
        event.clientY === startClientY
      ) {
        return;
      }
      hasMoved = true;
    }
    scheduleMove();
  };

  const handlePointerEnd = (event: PointerEvent): void => {
    finishDrag(event);
  };

  const handleLostPointerCapture = (event: PointerEvent): void => {
    if (activePointerId === event.pointerId) finishDrag(event);
  };

  const handleWindowBlur = (): void => {
    finishDrag();
  };

  card.addEventListener('pointerdown', handlePointerDown);
  card.addEventListener('pointermove', handlePointerMove);
  card.addEventListener('pointerup', handlePointerEnd);
  card.addEventListener('pointercancel', handlePointerEnd);
  card.addEventListener('lostpointercapture', handleLostPointerCapture);
  const windowTarget =
    options.windowTarget !== undefined
      ? options.windowTarget
      : typeof window !== 'undefined'
        ? (window as unknown as DragWindowTarget)
        : null;
  windowTarget?.addEventListener('blur', handleWindowBlur);

  return {
    isDragging: () => activePointerId !== null,
    hasMoved: () => hasMoved,
    finishDrag,
    dispose: () => {
      if (disposed) return;
      if (activePointerId !== null) finishDrag();
      cancelPendingMove();
      card.removeEventListener('pointerdown', handlePointerDown);
      card.removeEventListener('pointermove', handlePointerMove);
      card.removeEventListener('pointerup', handlePointerEnd);
      card.removeEventListener('pointercancel', handlePointerEnd);
      card.removeEventListener('lostpointercapture', handleLostPointerCapture);
      windowTarget?.removeEventListener('blur', handleWindowBlur);
      disposed = true;
    },
  };
}
