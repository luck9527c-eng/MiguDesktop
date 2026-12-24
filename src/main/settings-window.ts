import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow, screen, type WebContents } from 'electron';
import {
  SETTINGS_WINDOW_WIDTH,
  computeSettingsWindowHeight,
} from '../shared/window-sizing';

export interface SettingsWindowOptions {
  preloadPath: string;
  htmlPath: string;
  assetsDir: string;
  onHidden?: () => void;
}

export class SettingsWindowController {
  private win: BrowserWindow | null = null;
  private loaded = false;
  private pendingShow = false;
  private hiddenNotified = false;

  constructor(private readonly options: SettingsWindowOptions) {}

  private resolveIcon(): string | undefined {
    const ico = path.join(this.options.assetsDir, 'icon.ico');
    const png = path.join(this.options.assetsDir, 'icon.png');
    if (fs.existsSync(ico)) return ico;
    if (fs.existsSync(png)) return png;
    return undefined;
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const height = computeSettingsWindowHeight(
      screen.getPrimaryDisplay().workAreaSize.height,
    );

    const win = new BrowserWindow({
      width: SETTINGS_WINDOW_WIDTH,
      height,
      minWidth: SETTINGS_WINDOW_WIDTH,
      maxWidth: SETTINGS_WINDOW_WIDTH,
      minHeight: height,
      maxHeight: height,
      resizable: false,
      maximizable: false,
      minimizable: true,
      fullscreenable: false,
      show: false,
      title: '设置 — MiguDesktop',
      icon: this.resolveIcon(),
      backgroundColor: '#F7F8FA',
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color: '#FFFFFF00',
        symbolColor: '#4E5969',
        height: 40,
      },
      autoHideMenuBar: false,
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
    this.hiddenNotified = false;
    win.setMenu(null);
    try {
      win.setMenuBarVisibility(false);
      win.removeMenu();
    } catch {
      // Ignore platforms without a menu bar.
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

    win.on('closed', () => {
      if (this.win === win) {
        this.win = null;
        this.loaded = false;
        this.pendingShow = false;
        this.notifyHiddenOnce();
      }
    });

    void win.loadFile(this.options.htmlPath).catch((error: unknown) => {
      console.warn('[MiguDesktop] Failed to load Settings Window:', error);
    });
    return win;
  }

  private reveal(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    this.pendingShow = false;
    if (win.isMinimized()) win.restore();
    win.center();
    win.show();
    win.focus();
  }

  show(): void {
    const win = this.ensureWindow();
    if (this.loaded && win.isVisible()) {
      if (win.isMinimized()) win.restore();
      win.focus();
      return;
    }
    this.pendingShow = true;
    if (this.loaded) this.reveal(win);
  }

  hide(): void {
    this.pendingShow = false;
    const win = this.win;
    if (win) {
      this.win = null;
      this.loaded = false;
      if (!win.isDestroyed()) {
        try {
          win.hide();
        } catch {
          // Ignore hide races before deferred destroy.
        }
        setImmediate(() => {
          if (!win.isDestroyed()) {
            try {
              win.destroy();
            } catch {
              // Ignore destruction races.
            }
          }
        });
      }
    }
    this.notifyHiddenOnce();
  }

  private notifyHiddenOnce(): void {
    if (this.hiddenNotified) return;
    this.hiddenNotified = true;
    this.options.onHidden?.();
  }

  isVisible(): boolean {
    return (
      this.win !== null &&
      !this.win.isDestroyed() &&
      this.win.isVisible() &&
      !this.win.isMinimized()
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

  send(channel: string, payload: unknown): void {
    if (!this.win || this.win.isDestroyed()) return;
    try {
      this.win.webContents.send(channel, payload);
    } catch {
      // Renderer may be navigating; it refreshes state on mount.
    }
  }
}
