import { BrowserWindow, nativeTheme, screen, type WebContents } from 'electron';
import {
  LYRICS_WINDOW_SIZE,
  TASKBAR_LYRICS_WIDTH,
} from '../shared/defaults';
import { IPC } from '../shared/ipc';
import type {
  LyricsSettings,
  LyricsState,
  LyricsSurface,
  PlaybackState,
  ScreenPoint,
  TaskbarLyricsAlign,
  TaskbarTheme,
} from '../shared/types';
import { getBoundsDisplays } from './display';
import {
  resolveLyricsPosition,
  resolveTaskbarLyricsBounds,
  type BoundsDisplay,
} from './window-bounds';
import {
  Win32TaskbarIntegration,
  windowHandleFromBuffer,
} from './win32-taskbar';

export interface LyricsWindowOptions {
  preloadPath: string;
  htmlPath: string;
  getSurface: () => LyricsSurface;
  getPosition: () => ScreenPoint | null;
  savePosition: (position: ScreenPoint) => void;
  getTaskbarAlign: () => TaskbarLyricsAlign;
  getTaskbarOffsetX: () => number | null;
  saveTaskbarOffsetX: (offsetX: number) => void;
  getLocked: () => boolean;
  onCloseRequested: () => void;
  isQuitting: () => boolean;
  idleDestroyDelayMs?: number;
}

const TASKBAR_FALLBACK_INTERVAL_MS = 1500;
const DRAG_IDLE_TIMEOUT_MS = 15_000;
export const IDLE_DESTROY_DELAY_MS = 30_000;
const UNLOCK_REASSERT_DELAY_MS = 80;
const WM_INITMENU = 0x0116;
const TRAY_AVOID_SAFETY_MARGIN_DIP = 12;

/**
 * Transparent, always-on-top Desktop Lyrics overlay supporting two built-in
 * surfaces with zero external binaries:
 * - `floating`: frosted-glass floating capsule (`520x116`)
 * - `taskbar`: compact transparent strip anchored over the Windows taskbar
 *   using Route A (WinEventHook + Z-order-aware HWND_TOPMOST bounce)
 *
 * On Windows, calling `setMenuBarVisibility` / `setMinimumSize` / `setMaximumSize`
 * on a `frame: false, transparent: true` window can disturb DWM frame state. We
 * avoid all of those calls and recreate the lightweight window when the surface
 * size changes.
 */
export class LyricsWindowController {
  private win: BrowserWindow | null = null;
  private windowSurface: LyricsSurface | null = null;
  private windowSize: { width: number; height: number } | null = null;
  private loaded = false;
  private pendingShow = false;
  private moveTimer: ReturnType<typeof setTimeout> | null = null;
  private fallbackTopmostTimer: ReturnType<typeof setInterval> | null = null;
  private taskbarSupportActive = false;
  private taskbarYielded = false;
  private taskbarMouseThrough = true;
  private readonly taskbarIntegration: Win32TaskbarIntegration;
  private applyingBounds = false;
  private applyingBoundsTimer: ReturnType<typeof setTimeout> | null = null;
  private displayListenerAttached = false;
  private themeListenerAttached = false;
  private recreating = false;
  private dragOrigin: {
    cursorX: number;
    cursorY: number;
    winX: number;
    winY: number;
    displays: BoundsDisplay[];
    trayAvoidRightPx: number | null;
  } | null = null;
  private dragMoved = false;
  private dragTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private idleDestroyTimer: ReturnType<typeof setTimeout> | null = null;
  private idleDestroying = false;
  private unlockReassertTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPushedTaskbarTheme: TaskbarTheme | null | undefined = undefined;
  private readonly idleDestroyDelayMs: number;

  private readonly onDisplayMetricsChanged = (): void => {
    this.taskbarIntegration.invalidateOwnMonitorRect?.();
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.syncLayout();
    }
  };

  private readonly onNativeThemeUpdated = (): void => {
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) return;
    if (this.options.getSurface() !== 'taskbar') return;
    const theme =
      typeof this.taskbarIntegration.refreshTaskbarTheme === 'function'
        ? this.taskbarIntegration.refreshTaskbarTheme()
        : this.getTaskbarTheme();
    this.sendTaskbarTheme(theme);
  };

  constructor(private readonly options: LyricsWindowOptions) {
    this.idleDestroyDelayMs = Math.max(
      0,
      options.idleDestroyDelayMs ?? IDLE_DESTROY_DELAY_MS,
    );
    this.taskbarIntegration = new Win32TaskbarIntegration({
      getHwnd: () => this.getNativeHandle(),
      isEnabled: () => this.isTaskbarSupportNeeded(),
      isDragging: () => this.dragOrigin !== null,
      onFullscreenChanged: (yielded) => {
        this.applyTaskbarFullscreenYield(yielded);
      },
      onTaskbarThemeChanged: (theme) => {
        this.sendTaskbarTheme(theme);
      },
    });
  }

  /**
   * Taskbar tray-avoidance right edge in DIP (12 DIP safety margin included).
   * Returns null on non-Windows or when TrayNotifyWnd / DIP conversion fails.
   */
  private resolveTrayAvoidRightPx(): number | null {
    if (process.platform !== 'win32') return null;
    try {
      const rect = this.taskbarIntegration.getTrayNotifyRect();
      if (!rect || !Number.isFinite(rect.x) || rect.width <= 0) return null;
      const physicalRect = {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      };
      let trayLeftDip: number | null = null;
      const screenApi = screen as unknown as {
        screenToDipRect?: (
          window: unknown,
          rect: typeof physicalRect,
        ) => { x: number; y: number; width: number; height: number } | null;
        getDisplayMatching?: (rect: typeof physicalRect) => {
          scaleFactor?: number;
        } | null;
        getPrimaryDisplay?: () => { scaleFactor?: number } | null;
      };
      if (typeof screenApi.screenToDipRect === 'function') {
        try {
          const dip = screenApi.screenToDipRect(null, physicalRect);
          if (dip && Number.isFinite(dip.x)) trayLeftDip = dip.x;
        } catch {
          // Fall back to scaleFactor conversion below.
        }
      }
      if (trayLeftDip === null) {
        let scaleFactor = 1;
        try {
          const display =
            typeof screenApi.getPrimaryDisplay === 'function'
              ? screenApi.getPrimaryDisplay()
              : null;
          if (
            display &&
            typeof display.scaleFactor === 'number' &&
            Number.isFinite(display.scaleFactor) &&
            display.scaleFactor > 0
          ) {
            scaleFactor = display.scaleFactor;
          }
        } catch {
          scaleFactor = 1;
        }
        trayLeftDip = rect.x / scaleFactor;
      }
      if (trayLeftDip === null || !Number.isFinite(trayLeftDip)) return null;
      return Math.round(trayLeftDip - TRAY_AVOID_SAFETY_MARGIN_DIP);
    } catch {
      return null;
    }
  }

  private ensureDisplayListener(): void {
    if (!this.displayListenerAttached) {
      this.displayListenerAttached = true;
      screen.on('display-metrics-changed', this.onDisplayMetricsChanged);
      screen.on('display-added', this.onDisplayMetricsChanged);
      screen.on('display-removed', this.onDisplayMetricsChanged);
    }
    if (
      !this.themeListenerAttached &&
      nativeTheme &&
      typeof nativeTheme.on === 'function'
    ) {
      this.themeListenerAttached = true;
      nativeTheme.on('updated', this.onNativeThemeUpdated);
    }
  }

  private detachDisplayListener(): void {
    if (this.displayListenerAttached) {
      this.displayListenerAttached = false;
      screen.removeListener('display-metrics-changed', this.onDisplayMetricsChanged);
      screen.removeListener('display-added', this.onDisplayMetricsChanged);
      screen.removeListener('display-removed', this.onDisplayMetricsChanged);
    }
    if (
      this.themeListenerAttached &&
      nativeTheme &&
      typeof nativeTheme.removeListener === 'function'
    ) {
      this.themeListenerAttached = false;
      nativeTheme.removeListener('updated', this.onNativeThemeUpdated);
    }
  }

  private getNativeHandle(): bigint | null {
    if (!this.win || this.win.isDestroyed()) return null;
    try {
      return windowHandleFromBuffer(this.win.getNativeWindowHandle());
    } catch {
      return null;
    }
  }

  private isTaskbarSupportNeeded(): boolean {
    return (
      this.win !== null &&
      !this.win.isDestroyed() &&
      this.win.isVisible() &&
      this.options.getSurface() === 'taskbar'
    );
  }

  private applyTaskbarFullscreenYield(yielded: boolean): void {
    this.taskbarYielded = yielded;
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    try {
      win.setOpacity(yielded ? 0 : 1);
    } catch {
      // Opacity is unavailable on a few exotic window managers.
    }
    if (yielded) {
      try {
        win.setAlwaysOnTop(false);
      } catch {
        // Ignore topmost lowering failure during fullscreen yield.
      }
      return;
    }
    if (this.taskbarSupportActive) this.enforceTopmost(win);
  }

  private computeTargetBounds(): {
    surface: LyricsSurface;
    x: number;
    y: number;
    width: number;
    height: number;
  } {
    const surface = this.options.getSurface();
    const displays = getBoundsDisplays();
    if (surface === 'taskbar') {
      const trayAvoidRightPx = this.resolveTrayAvoidRightPx();
      const rect = resolveTaskbarLyricsBounds(
        displays,
        this.options.getTaskbarAlign(),
        this.options.getTaskbarOffsetX(),
        TASKBAR_LYRICS_WIDTH,
        trayAvoidRightPx,
      );
      return { surface, ...rect };
    }
    const pos = resolveLyricsPosition(this.options.getPosition(), displays);
    return {
      surface,
      x: pos.x,
      y: pos.y,
      width: LYRICS_WINDOW_SIZE.width,
      height: LYRICS_WINDOW_SIZE.height,
    };
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    this.ensureDisplayListener();

    const target = this.computeTargetBounds();
    const win = new BrowserWindow({
      x: target.x,
      y: target.y,
      width: target.width,
      height: target.height,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      focusable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      title: '',
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });

    this.win = win;
    this.windowSurface = target.surface;
    this.windowSize = { width: target.width, height: target.height };
    this.loaded = false;
    this.lastPushedTaskbarTheme = undefined;
    this.enforceTopmost(win);

    if (process.platform === 'win32' && target.surface === 'taskbar') {
      try {
        const hookable = win as unknown as {
          hookWindowMessage?: (
            message: number,
            callback: () => void,
          ) => void;
        };
        if (typeof hookable.hookWindowMessage === 'function') {
          hookable.hookWindowMessage(WM_INITMENU, () => {
            try {
              if (win.isDestroyed()) return;
              win.setEnabled(false);
              setImmediate(() => {
                try {
                  if (!win.isDestroyed()) win.setEnabled(true);
                } catch {
                  // Ignore re-enable failures if the window is closing.
                }
              });
            } catch {
              // Ignore native menu suppression failures.
            }
          });
        }
      } catch {
        // WM_INITMENU suppression is a best-effort taskbar enhancement.
      }
    }

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => {
      event.preventDefault();
    });

    const markLoadedAndReveal = (): void => {
      if (this.win !== win) return;
      this.loaded = true;
      if (this.pendingShow && !win.isDestroyed() && !win.isVisible()) {
        this.reveal(win);
      }
    };
    win.once('ready-to-show', markLoadedAndReveal);
    win.webContents.once('did-finish-load', markLoadedAndReveal);

    win.on('move', () => {
      if (this.applyingBounds || this.dragOrigin !== null) return;
      this.schedulePositionSave(win);
    });
    win.on('close', (event) => {
      if (
        this.options.isQuitting() ||
        this.recreating ||
        this.idleDestroying
      ) {
        return;
      }
      event.preventDefault();
      this.hide();
      this.options.onCloseRequested();
    });
    win.on('closed', () => {
      if (this.win !== win) return;
      this.clearIdleDestroyTimer();
      this.clearUnlockReassertTimer();
      this.stopTaskbarKeepalive();
      this.clearDragTimeout();
      this.clearApplyingBoundsTimer();
      if (!this.recreating) this.detachDisplayListener();
      if (this.moveTimer !== null) {
        clearTimeout(this.moveTimer);
        this.moveTimer = null;
      }
      this.dragOrigin = null;
      this.dragMoved = false;
      this.win = null;
      this.windowSurface = null;
      this.windowSize = null;
      this.loaded = false;
      this.idleDestroying = false;
      if (!this.recreating) this.pendingShow = false;
    });

    void win.loadFile(this.options.htmlPath).catch((error: unknown) => {
      console.warn('[MiguDesktop] Failed to load Lyrics Window:', error);
    });
    return win;
  }

  private recreateWindow(showAfter: boolean): void {
    const previous = this.win;
    this.clearIdleDestroyTimer();
    this.clearUnlockReassertTimer();
    this.stopTaskbarKeepalive();
    this.clearDragTimeout();
    this.clearApplyingBoundsTimer();
    if (this.moveTimer !== null) {
      clearTimeout(this.moveTimer);
      this.moveTimer = null;
    }
    this.dragOrigin = null;
    this.dragMoved = false;
    this.recreating = true;
    try {
      this.win = null;
      this.windowSurface = null;
      this.windowSize = null;
      this.loaded = false;
      if (previous && !previous.isDestroyed()) {
        previous.destroy();
      }
    } finally {
      this.recreating = false;
    }
    if (showAfter) {
      this.show();
    } else {
      this.detachDisplayListener();
    }
  }

  private enforceTopmost(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    if (this.taskbarYielded) return;
    try {
      win.setAlwaysOnTop(true, 'screen-saver', 1);
    } catch {
      try {
        win.setAlwaysOnTop(true, 'floating');
      } catch {
        win.setAlwaysOnTop(true);
      }
    }
    if (this.options.getSurface() === 'taskbar') {
      if (this.taskbarIntegration.hasNativeBackend()) {
        this.taskbarIntegration.ensureAttached();
      } else {
        try {
          win.moveTop();
        } catch {
          // Ignore moveTop failures on unsupported window managers.
        }
      }
    }
  }

  private syncTaskbarKeepalive(): void {
    const needsKeepalive =
      this.win !== null &&
      !this.win.isDestroyed() &&
      this.win.isVisible() &&
      this.options.getSurface() === 'taskbar';

    if (needsKeepalive) {
      if (!this.taskbarSupportActive) this.startTaskbarSupport();
    } else if (this.taskbarSupportActive) {
      this.stopTaskbarKeepalive();
    }
  }

  private startTaskbarSupport(): void {
    this.taskbarSupportActive = true;
    if (this.taskbarYielded) {
      this.taskbarYielded = false;
      try {
        this.win?.setOpacity(1);
      } catch {
        // Ignore opacity restore failures.
      }
    }
    this.stopFallbackTopmost();
    const started = this.taskbarIntegration.start();
    if (!started) this.startFallbackTopmost();
  }

  private startFallbackTopmost(): void {
    if (this.fallbackTopmostTimer !== null) return;
    const tick = (): void => {
      const win = this.win;
      if (
        !win ||
        win.isDestroyed() ||
        !win.isVisible() ||
        this.options.getSurface() !== 'taskbar' ||
        this.taskbarYielded ||
        this.dragOrigin !== null
      ) {
        return;
      }
      this.enforceTopmost(win);
    };
    this.fallbackTopmostTimer = setInterval(tick, TASKBAR_FALLBACK_INTERVAL_MS);
    tick();
  }

  private stopFallbackTopmost(): void {
    if (this.fallbackTopmostTimer !== null) {
      clearInterval(this.fallbackTopmostTimer);
      this.fallbackTopmostTimer = null;
    }
  }

  private stopTaskbarKeepalive(): void {
    this.taskbarSupportActive = false;
    this.stopFallbackTopmost();
    this.taskbarIntegration.stop();
    if (this.taskbarYielded) {
      this.taskbarYielded = false;
      if (this.win && !this.win.isDestroyed()) {
        try {
          this.win.setOpacity(1);
          this.win.setAlwaysOnTop(true, 'screen-saver', 1);
        } catch {
          // Restoring opacity/topmost during teardown is best-effort.
        }
      }
    }
  }

  /** Full cleanup for app shutdown (before-quit / will-quit). */
  disposeTaskbarIntegration(): void {
    this.clearIdleDestroyTimer();
    this.clearUnlockReassertTimer();
    this.detachDisplayListener();
    this.stopTaskbarKeepalive();
    this.taskbarIntegration.dispose();
  }

  private clearIdleDestroyTimer(): void {
    if (this.idleDestroyTimer !== null) {
      clearTimeout(this.idleDestroyTimer);
      this.idleDestroyTimer = null;
    }
  }

  private clearUnlockReassertTimer(): void {
    if (this.unlockReassertTimer !== null) {
      clearTimeout(this.unlockReassertTimer);
      this.unlockReassertTimer = null;
    }
  }

  private scheduleIdleDestroy(): void {
    this.clearIdleDestroyTimer();
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    this.idleDestroyTimer = setTimeout(() => {
      this.idleDestroyTimer = null;
      const current = this.win;
      if (!current || current.isDestroyed() || current.isVisible()) return;
      this.idleDestroying = true;
      try {
        current.destroy();
      } catch {
        this.idleDestroying = false;
      }
    }, this.idleDestroyDelayMs);
  }

  private applyPositionOnly(
    win: BrowserWindow,
    x: number,
    y: number,
    enforceTopmost = true,
  ): void {
    this.clearApplyingBoundsTimer();
    if (win.isDestroyed()) return;
    const size = this.windowSize;
    this.applyingBounds = true;
    try {
      if (size) {
        win.setBounds(
          { x, y, width: size.width, height: size.height },
          false,
        );
      } else {
        win.setPosition(x, y, false);
      }
      if (enforceTopmost) this.enforceTopmost(win);
    } finally {
      this.applyingBoundsTimer = setTimeout(() => {
        this.applyingBoundsTimer = null;
        this.applyingBounds = false;
      }, 60);
    }
  }

  private clearApplyingBoundsTimer(): void {
    if (this.applyingBoundsTimer !== null) {
      clearTimeout(this.applyingBoundsTimer);
      this.applyingBoundsTimer = null;
    }
    this.applyingBounds = false;
  }

  private applyLockedState(win: BrowserWindow, locked: boolean): void {
    if (win.isDestroyed()) return;
    try {
      if (locked) {
        win.setIgnoreMouseEvents(true, { forward: true });
        return;
      }
      if (
        this.options.getSurface() === 'taskbar' &&
        this.dragOrigin === null &&
        this.taskbarMouseThrough
      ) {
        win.setIgnoreMouseEvents(true, { forward: true });
      } else {
        win.setIgnoreMouseEvents(false);
      }
    } catch {
      // Ignore unsupported mouse pass-through states on unusual platforms.
    }
  }

  setMouseThrough(ignore: boolean): void {
    this.taskbarMouseThrough = ignore === true;
    if (!this.win || this.win.isDestroyed()) return;
    this.applyLockedState(this.win, this.options.getLocked());
  }

  private schedulePositionSave(win: BrowserWindow): void {
    if (this.moveTimer !== null) clearTimeout(this.moveTimer);
    this.moveTimer = setTimeout(() => {
      this.moveTimer = null;
      this.saveCurrentPosition(win);
    }, 220);
  }

  private saveCurrentPosition(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    const [x, y] = win.getPosition();
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;

    if (this.options.getSurface() === 'taskbar') {
      const displays = getBoundsDisplays();
      const align = this.options.getTaskbarAlign();
      const trayAvoidRightPx = this.resolveTrayAvoidRightPx();
      const snapped = resolveTaskbarLyricsBounds(
        displays,
        align,
        x,
        TASKBAR_LYRICS_WIDTH,
        trayAvoidRightPx,
      );
      if (Math.round(y) !== snapped.y || Math.round(x) !== snapped.x) {
        this.applyPositionOnly(win, snapped.x, snapped.y);
      }
      const currentOffset = this.options.getTaskbarOffsetX();
      if (currentOffset === null) {
        const autoAligned = resolveTaskbarLyricsBounds(
          displays,
          align,
          null,
          TASKBAR_LYRICS_WIDTH,
          trayAvoidRightPx,
        );
        if (snapped.x === autoAligned.x) return;
      }
      if (currentOffset !== snapped.x) {
        this.options.saveTaskbarOffsetX(snapped.x);
      }
      return;
    }

    const point = { x: Math.round(x), y: Math.round(y) };
    const current = this.options.getPosition();
    if (current && current.x === point.x && current.y === point.y) return;
    if (!current) {
      const fallback = resolveLyricsPosition(null, getBoundsDisplays());
      if (fallback.x === point.x && fallback.y === point.y) return;
    }
    this.options.savePosition(point);
  }

  /** Persist a debounced lyrics position before quit / Windows logoff. */
  flushPendingPosition(): void {
    if (this.moveTimer === null) return;
    clearTimeout(this.moveTimer);
    this.moveTimer = null;
    if (this.win && !this.win.isDestroyed()) {
      this.saveCurrentPosition(this.win);
    }
  }

  private clearDragTimeout(): void {
    if (this.dragTimeoutTimer !== null) {
      clearTimeout(this.dragTimeoutTimer);
      this.dragTimeoutTimer = null;
    }
  }

  private scheduleDragTimeout(): void {
    this.clearDragTimeout();
    this.dragTimeoutTimer = setTimeout(() => {
      this.dragTimeoutTimer = null;
      if (!this.dragOrigin) return;
      // Pointer-up can be lost when the taskbar or Start Menu steals capture.
      // Clearing the drag state after idle time lets Win32 topmost recovery
      // and mouse pass-through resume instead of staying stuck forever.
      const moved = this.dragMoved;
      this.dragOrigin = null;
      this.dragMoved = false;
      this.taskbarMouseThrough = this.options.getSurface() === 'taskbar';
      this.taskbarIntegration.invalidateOwnMonitorRect?.();
      if (this.win && !this.win.isDestroyed()) {
        if (moved) this.saveCurrentPosition(this.win);
        this.applyLockedState(this.win, this.options.getLocked());
        if (this.taskbarSupportActive) this.enforceTopmost(this.win);
      }
    }, DRAG_IDLE_TIMEOUT_MS);
  }

  private reveal(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    this.pendingShow = false;
    const target = this.computeTargetBounds();
    this.applyPositionOnly(win, target.x, target.y, false);
    this.taskbarIntegration.invalidateOwnMonitorRect?.();
    if (win.isMinimized()) win.restore();
    if (win.isDestroyed()) return;
    win.showInactive();
    this.taskbarIntegration.ensureRenderWidgetVisible();
    this.enforceTopmost(win);
    this.syncTaskbarKeepalive();
    const locked = this.options.getLocked();
    if (
      !locked &&
      this.options.getSurface() === 'taskbar' &&
      this.dragOrigin === null &&
      this.taskbarMouseThrough
    ) {
      try {
        // Force Electron's forwarding hook to be re-attached after hide().
        win.setIgnoreMouseEvents(false);
      } catch {
        // Ignore mouse forwarding refresh failures.
      }
    }
    this.applyLockedState(win, locked);
    this.sendTaskbarTheme(this.getTaskbarTheme());
  }

  show(): void {
    this.clearIdleDestroyTimer();
    const target = this.computeTargetBounds();
    if (
      this.win &&
      !this.win.isDestroyed() &&
      (this.windowSurface !== target.surface ||
        this.windowSize?.width !== target.width ||
        this.windowSize?.height !== target.height)
    ) {
      this.recreateWindow(true);
      return;
    }
    const win = this.ensureWindow();
    this.pendingShow = true;
    if (this.loaded) {
      this.reveal(win);
    } else {
      this.applyPositionOnly(win, target.x, target.y);
      this.applyLockedState(win, this.options.getLocked());
    }
  }

  hide(): void {
    this.pendingShow = false;
    this.clearUnlockReassertTimer();
    this.clearDragTimeout();
    this.dragOrigin = null;
    this.dragMoved = false;
    this.taskbarMouseThrough = this.options.getSurface() === 'taskbar';
    this.flushPendingPosition();
    this.clearApplyingBoundsTimer();
    if (this.win && !this.win.isDestroyed()) this.win.hide();
    this.stopTaskbarKeepalive();
    this.scheduleIdleDestroy();
  }

  startDrag(): void {
    if (!this.win || this.win.isDestroyed() || this.options.getLocked()) return;
    if (this.moveTimer !== null) {
      clearTimeout(this.moveTimer);
      this.moveTimer = null;
    }
    const cursor = screen.getCursorScreenPoint();
    const [winX, winY] = this.win.getPosition();
    const displays = getBoundsDisplays();
    const trayAvoidRightPx =
      this.options.getSurface() === 'taskbar'
        ? this.resolveTrayAvoidRightPx()
        : null;
    this.taskbarMouseThrough = false;
    this.clearDragTimeout();
    this.dragMoved = false;
    this.dragOrigin = {
      cursorX: cursor.x,
      cursorY: cursor.y,
      winX,
      winY,
      displays,
      trayAvoidRightPx,
    };
    this.scheduleDragTimeout();
    this.applyLockedState(this.win, false);
  }

  moveDrag(): void {
    if (
      !this.win ||
      this.win.isDestroyed() ||
      !this.dragOrigin ||
      this.options.getLocked()
    ) {
      return;
    }
    const cursor = screen.getCursorScreenPoint();
    const nextX = Math.round(
      this.dragOrigin.winX + (cursor.x - this.dragOrigin.cursorX),
    );
    const nextY = Math.round(
      this.dragOrigin.winY + (cursor.y - this.dragOrigin.cursorY),
    );

    this.applyingBounds = true;
    try {
      if (this.options.getSurface() === 'taskbar') {
        const snapped = resolveTaskbarLyricsBounds(
          this.dragOrigin.displays,
          this.options.getTaskbarAlign(),
          nextX,
          TASKBAR_LYRICS_WIDTH,
          this.dragOrigin.trayAvoidRightPx,
        );
        const width = this.windowSize?.width ?? snapped.width;
        const height = this.windowSize?.height ?? snapped.height;
        if (
          snapped.x !== this.dragOrigin.winX ||
          snapped.y !== this.dragOrigin.winY
        ) {
          this.dragMoved = true;
        }
        this.win.setBounds(
          { x: snapped.x, y: snapped.y, width, height },
          false,
        );
      } else {
        const size = this.windowSize ?? LYRICS_WINDOW_SIZE;
        if (
          nextX !== this.dragOrigin.winX ||
          nextY !== this.dragOrigin.winY
        ) {
          this.dragMoved = true;
        }
        this.win.setBounds(
          { x: nextX, y: nextY, width: size.width, height: size.height },
          false,
        );
      }
    } finally {
      this.applyingBounds = false;
    }
    this.scheduleDragTimeout();
  }

  endDrag(): void {
    this.clearDragTimeout();
    if (!this.dragOrigin) return;
    const moved = this.dragMoved;
    this.dragOrigin = null;
    this.dragMoved = false;
    this.taskbarIntegration.invalidateOwnMonitorRect?.();
    if (this.win && !this.win.isDestroyed()) {
      if (moved) this.saveCurrentPosition(this.win);
    }
  }

  syncLayout(): void {
    if (!this.win || this.win.isDestroyed()) return;
    const target = this.computeTargetBounds();
    const sizeChanged =
      this.windowSurface !== target.surface ||
      this.windowSize?.width !== target.width ||
      this.windowSize?.height !== target.height;
    if (sizeChanged) {
      const shouldShow = this.win.isVisible() || this.pendingShow;
      this.recreateWindow(shouldShow);
      return;
    }
    this.applyPositionOnly(this.win, target.x, target.y);
    this.taskbarIntegration.invalidateOwnMonitorRect?.();
    this.syncTaskbarKeepalive();
  }

  setLocked(locked: boolean): void {
    if (locked && this.dragOrigin !== null) {
      this.clearDragTimeout();
      const moved = this.dragMoved;
      this.dragOrigin = null;
      this.dragMoved = false;
      this.taskbarIntegration.invalidateOwnMonitorRect?.();
      if (moved && this.win && !this.win.isDestroyed()) {
        this.saveCurrentPosition(this.win);
      }
    }
    if (this.win && !this.win.isDestroyed()) {
      this.applyLockedState(this.win, locked);
    }
    if (
      !locked &&
      this.win &&
      !this.win.isDestroyed() &&
      this.win.isVisible() &&
      this.options.getSurface() === 'taskbar'
    ) {
      this.clearUnlockReassertTimer();
      this.taskbarIntegration.ensureRenderWidgetVisible();
      this.taskbarIntegration.ensureAboveTaskbar();
      this.unlockReassertTimer = setTimeout(() => {
        this.unlockReassertTimer = null;
        const win = this.win;
        if (
          !win ||
          win.isDestroyed() ||
          !win.isVisible() ||
          this.options.getSurface() !== 'taskbar'
        ) {
          return;
        }
        this.taskbarIntegration.ensureRenderWidgetVisible();
        this.taskbarIntegration.ensureAboveTaskbar();
      }, UNLOCK_REASSERT_DELAY_MS);
    }
  }

  getTaskbarTheme(): TaskbarTheme | null {
    try {
      return this.taskbarIntegration.getTaskbarTheme();
    } catch {
      return null;
    }
  }

  isVisible(): boolean {
    return (
      this.win !== null && !this.win.isDestroyed() && this.win.isVisible()
    );
  }

  getWebContents(): WebContents | null {
    if (!this.win || this.win.isDestroyed()) return null;
    return this.win.webContents;
  }

  isSender(webContents: WebContents): boolean {
    return (
      this.win !== null &&
      !this.win.isDestroyed() &&
      this.win.webContents === webContents
    );
  }

  private send(channel: string, payload: unknown): boolean {
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) {
      return false;
    }
    try {
      this.win.webContents.send(channel, payload);
      return true;
    } catch {
      // Renderer may be navigating/loading; it fetches a snapshot on mount.
      return false;
    }
  }

  sendLyricsState(state: LyricsState): void {
    this.send(IPC.EventLyricsStateChanged, state);
  }

  sendPlayback(state: PlaybackState): void {
    this.send(IPC.EventPlaybackChanged, state);
  }

  sendSettings(settings: LyricsSettings): void {
    this.send(IPC.EventLyricsSettingsChanged, settings);
  }

  sendTaskbarTheme(theme: TaskbarTheme | null): void {
    if (this.lastPushedTaskbarTheme === theme) return;
    if (this.send(IPC.EventTaskbarThemeChanged, theme)) {
      this.lastPushedTaskbarTheme = theme;
    }
  }
}
