import { BrowserWindow, type WebContents } from 'electron';
import {
  MINI_PLAYER_SIZE,
  createIdlePlaybackState,
} from '../shared/defaults';
import { IPC } from '../shared/ipc';
import type { PlaybackState, ScreenPoint } from '../shared/types';
import { getBoundsDisplays } from './display';
import { resolveMiniPlayerPosition } from './window-bounds';

export interface MiniPlayerWindowOptions {
  preloadPath: string;
  htmlPath: string;
  getPosition: () => ScreenPoint | null;
  savePosition: (position: ScreenPoint) => void;
  isQuitting: () => boolean;
  idleDestroyDelayMs?: number;
}

export const IDLE_DESTROY_DELAY_MS = 30_000;

export class MiniPlayerController {
  private win: BrowserWindow | null = null;
  private loaded = false;
  private pendingShow = false;
  private applyingPosition = false;
  private moveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPlayback: PlaybackState = createIdlePlaybackState();
  private idleDestroyTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly idleDestroyDelayMs: number;

  constructor(private readonly options: MiniPlayerWindowOptions) {
    this.idleDestroyDelayMs = Math.max(
      0,
      options.idleDestroyDelayMs ?? IDLE_DESTROY_DELAY_MS,
    );
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;

    const win = new BrowserWindow({
      width: MINI_PLAYER_SIZE.width,
      height: MINI_PLAYER_SIZE.height,
      minWidth: MINI_PLAYER_SIZE.width,
      maxWidth: MINI_PLAYER_SIZE.width,
      minHeight: MINI_PLAYER_SIZE.height,
      maxHeight: MINI_PLAYER_SIZE.height,
      frame: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      transparent: false,
      backgroundColor: '#FFFFFF',
      show: false,
      title: 'MiguDesktop Mini Player',
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        spellcheck: false,
      },
    });

    this.win = win;
    this.loaded = false;
    win.setMenu(null);
    try {
      win.setMenuBarVisibility(false);
      win.removeMenu();
    } catch {
      // Ignore platforms without a menu bar.
    }
    try {
      win.setAlwaysOnTop(true, 'floating');
    } catch {
      win.setAlwaysOnTop(true);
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

    win.on('move', () => this.schedulePositionSave(win));
    win.on('close', (event) => {
      if (this.options.isQuitting()) return;
      event.preventDefault();
      this.hide();
    });
    win.on('closed', () => {
      this.clearIdleDestroyTimer();
      if (this.moveTimer !== null) {
        clearTimeout(this.moveTimer);
        this.moveTimer = null;
      }
      if (this.win === win) {
        this.win = null;
        this.loaded = false;
        this.pendingShow = false;
      }
    });

    void win.loadFile(this.options.htmlPath).catch((error: unknown) => {
      console.warn('[MiguDesktop] Failed to load Mini Player:', error);
    });
    return win;
  }

  private reveal(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    this.pendingShow = false;
    this.applyPosition(win);
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    this.sendPlayback(this.lastPlayback);
  }

  private applyPosition(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    const point = resolveMiniPlayerPosition(
      this.options.getPosition(),
      getBoundsDisplays(),
    );
    this.applyingPosition = true;
    try {
      win.setPosition(point.x, point.y, false);
    } finally {
      this.applyingPosition = false;
    }
  }

  private schedulePositionSave(win: BrowserWindow): void {
    if (this.applyingPosition || win.isDestroyed() || !win.isVisible()) return;
    if (this.moveTimer !== null) clearTimeout(this.moveTimer);
    this.moveTimer = setTimeout(() => {
      this.moveTimer = null;
      if (win.isDestroyed() || !win.isVisible() || win.isMinimized()) return;
      const [x, y] = win.getPosition();
      if (Number.isFinite(x) && Number.isFinite(y)) {
        this.options.savePosition({ x: Math.round(x), y: Math.round(y) });
      }
    }, 250);
  }

  /** Persist a debounced move before quit / Windows session termination. */
  flushPendingPosition(): void {
    if (this.moveTimer === null) return;
    clearTimeout(this.moveTimer);
    this.moveTimer = null;
    if (!this.win || this.win.isDestroyed() || this.win.isMinimized()) return;
    const [x, y] = this.win.getPosition();
    if (Number.isFinite(x) && Number.isFinite(y)) {
      this.options.savePosition({ x: Math.round(x), y: Math.round(y) });
    }
  }

  show(): void {
    this.clearIdleDestroyTimer();
    const win = this.ensureWindow();
    this.pendingShow = true;
    if (this.loaded) this.reveal(win);
  }

  hide(): void {
    this.pendingShow = false;
    this.flushPendingPosition();
    if (this.win && !this.win.isDestroyed()) this.win.hide();
    this.scheduleIdleDestroy();
  }

  focusOrShow(): void {
    this.clearIdleDestroyTimer();
    const win = this.ensureWindow();
    if (this.loaded && win.isVisible()) {
      if (win.isMinimized()) win.restore();
      win.focus();
      return;
    }
    this.pendingShow = true;
    if (this.loaded) this.reveal(win);
  }

  toggle(): void {
    if (this.isVisible()) this.hide();
    else this.show();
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

  sendPlayback(state: PlaybackState): void {
    this.lastPlayback = state;
    if (!this.win || this.win.isDestroyed() || !this.win.isVisible()) return;
    try {
      this.win.webContents.send(IPC.EventPlaybackChanged, state);
    } catch {
      // The renderer may be navigating; it fetches fresh state on load.
    }
  }

  getLastPlayback(): PlaybackState {
    return this.lastPlayback;
  }

  private clearIdleDestroyTimer(): void {
    if (this.idleDestroyTimer !== null) {
      clearTimeout(this.idleDestroyTimer);
      this.idleDestroyTimer = null;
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
      try {
        current.destroy();
      } catch {
        // Ignore destruction races; the next show() recreates the window.
      }
    }, this.idleDestroyDelayMs);
  }
}
