import type { LyricsApi } from '../../shared/ipc';
import type { LyricsSurface } from '../../shared/types';

export interface EventTargetLike {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void;
}

export interface HoverResizeObserverLike {
  observe(target: Element): void;
  disconnect(): void;
}

export interface TaskbarHoverOptions {
  card: HTMLElement;
  api: Pick<LyricsApi, 'setMouseThrough'>;
  getSurface: () => LyricsSurface;
  isLocked: () => boolean;
  isDragging: () => boolean;
  onLayoutChanged?: () => void;
  windowTarget?: EventTargetLike | null;
  documentTarget?: EventTargetLike | null;
  resizeObserverFactory?: (callback: () => void) => HoverResizeObserverLike | null;
}

export interface TaskbarHoverController {
  setHovered(hovered: boolean): void;
  invalidateRect(): void;
  invalidateMouseThrough(): void;
  reset(): void;
  syncMode(
    point?: { clientX: number; clientY: number } | null | boolean,
    force?: boolean,
  ): void;
  dispose(): void;
}

interface CardRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export function createTaskbarHoverController(
  options: TaskbarHoverOptions,
): TaskbarHoverController {
  const { card, api } = options;
  let hovered = false;
  let lastMouseThrough: boolean | null = null;
  let cachedRect: CardRect | null = null;
  let disposed = false;
  let resizeObserver: HoverResizeObserverLike | null = null;

  const canHover = (): boolean =>
    options.getSurface() === 'taskbar' && !options.isLocked();

  const pushMouseThrough = (ignore: boolean): void => {
    if (lastMouseThrough === ignore) return;
    lastMouseThrough = ignore;
    api.setMouseThrough(ignore);
  };

  const invalidateRect = (): void => {
    cachedRect = null;
  };

  const invalidateMouseThrough = (): void => {
    lastMouseThrough = null;
  };

  const reset = (): void => {
    if (disposed) return;
    hovered = false;
    card.classList.toggle('is-hovered', false);
    invalidateRect();
    lastMouseThrough = null;
  };

  const getRect = (): CardRect => {
    if (!cachedRect) {
      const rect = card.getBoundingClientRect();
      cachedRect = {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      };
    }
    return cachedRect;
  };

  const isPointInside = (clientX: number, clientY: number): boolean => {
    const rect = getRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    return (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    );
  };

  const applyHovered = (nextHovered: boolean): void => {
    if (hovered === nextHovered) return;
    hovered = nextHovered;
    card.classList.toggle('is-hovered', nextHovered);
    // Toggling is-hovered can change the shrink-wrapped taskbar width.
    invalidateRect();
    options.onLayoutChanged?.();
  };

  const setHovered = (nextHovered: boolean): void => {
    if (disposed) return;
    const next = nextHovered === true && canHover();
    applyHovered(next);
    if (canHover()) pushMouseThrough(!next);
  };

  const handleMouseMove = (event: Event): void => {
    if (disposed || !canHover()) return;
    if (options.isDragging()) {
      applyHovered(true);
      pushMouseThrough(false);
      return;
    }
    const mouse = event as MouseEvent;
    const next = isPointInside(mouse.clientX, mouse.clientY);
    applyHovered(next);
    pushMouseThrough(!next);
  };

  const handleMouseLeave = (): void => {
    if (disposed || !canHover() || options.isDragging()) return;
    applyHovered(false);
    pushMouseThrough(true);
  };

  const handleLayoutInvalidated = (): void => {
    if (disposed) return;
    invalidateRect();
    options.onLayoutChanged?.();
  };

  const syncMode = (
    pointOrForce?: { clientX: number; clientY: number } | null | boolean,
    force = false,
  ): void => {
    if (disposed) return;
    const resolvedForce =
      typeof pointOrForce === 'boolean' ? pointOrForce : force === true;
    const point =
      typeof pointOrForce === 'boolean' ? undefined : pointOrForce;
    if (resolvedForce) lastMouseThrough = null;
    invalidateRect();
    if (!canHover()) {
      applyHovered(false);
      // Locked state mouse pass-through is owned by the main process.
      lastMouseThrough = null;
      return;
    }
    if (point !== undefined) {
      const next = point
        ? isPointInside(point.clientX, point.clientY)
        : false;
      applyHovered(next);
      pushMouseThrough(!next);
      return;
    }
    if (options.isDragging()) {
      applyHovered(true);
      pushMouseThrough(false);
      return;
    }
    pushMouseThrough(!hovered);
  };

  const windowTarget =
    options.windowTarget !== undefined
      ? options.windowTarget
      : typeof window !== 'undefined'
        ? (window as unknown as EventTargetLike)
        : null;
  const documentTarget =
    options.documentTarget !== undefined
      ? options.documentTarget
      : typeof document !== 'undefined'
        ? (document as unknown as EventTargetLike)
        : null;

  windowTarget?.addEventListener('mousemove', handleMouseMove);
  windowTarget?.addEventListener('resize', handleLayoutInvalidated);
  documentTarget?.addEventListener('mouseleave', handleMouseLeave);

  const observerFactory =
    options.resizeObserverFactory ??
    (typeof ResizeObserver === 'function'
      ? (callback: () => void): HoverResizeObserverLike =>
          new ResizeObserver(() => callback())
      : null);
  if (observerFactory) {
    resizeObserver = observerFactory(handleLayoutInvalidated);
    resizeObserver?.observe(card);
  }

  return {
    setHovered,
    invalidateRect,
    invalidateMouseThrough,
    reset,
    syncMode,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      windowTarget?.removeEventListener('mousemove', handleMouseMove);
      windowTarget?.removeEventListener('resize', handleLayoutInvalidated);
      documentTarget?.removeEventListener('mouseleave', handleMouseLeave);
      resizeObserver?.disconnect();
      resizeObserver = null;
    },
  };
}
