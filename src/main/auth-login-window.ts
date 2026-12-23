import { BrowserWindow, shell } from 'electron';
import { HOME_URL } from '../shared/defaults';
import { classifyUrl, isMiguAuthRelayUrl } from '../shared/url-policy';
import type { LoginWindowCreateOptions } from './auth-manager';

export interface AuthLoginWindowOptions extends LoginWindowCreateOptions {
  userAgent: string;
  onLog?: (message: string) => void;
}

/**
 * Create the isolated login window used by encrypted credential auto-login.
 * It uses the default persistent session (so the login cookies land where the
 * Main Window sees them) but keeps renderer isolation and never attaches a
 * preload or node integration to passport.migu.cn.
 */
export function createAuthLoginWindow(
  options: AuthLoginWindowOptions,
): BrowserWindow {
  const win = new BrowserWindow({
    width: 520,
    height: 720,
    minWidth: 420,
    minHeight: 560,
    show: options.show,
    title: '登录 — 咪咕音乐',
    autoHideMenuBar: false,
    backgroundColor: '#FFFFFF',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  });

  win.setMenu(null);
  try {
    win.setMenuBarVisibility(false);
    win.removeMenu();
  } catch {
    // Ignore platforms without a menu bar.
  }
  win.webContents.setUserAgent(options.userAgent);
  win.webContents.setWindowOpenHandler(({ url }) => {
    const decision = classifyUrl(url, HOME_URL);
    if (decision.kind === 'external') {
      void shell.openExternal(decision.url).catch(() => undefined);
    }
    return { action: 'deny' };
  });

  const safeOriginPath = (rawUrl: string): string => {
    try {
      const parsed = new URL(rawUrl);
      return `${parsed.origin}${parsed.pathname}`.slice(0, 120);
    } catch {
      return rawUrl ? 'invalid-url' : 'empty';
    }
  };
  const guardNavigation = (
    event: { preventDefault(): void },
    rawUrl: string,
  ): void => {
    const decision = classifyUrl(rawUrl, HOME_URL);
    if (decision.kind === 'unsafe') {
      event.preventDefault();
      options.onLog?.(`auto-login nav-blocked kind=unsafe url=${safeOriginPath(rawUrl)}`);
      return;
    }
    if (
      decision.kind === 'auth-popup' ||
      decision.kind === 'migu-internal' ||
      isMiguAuthRelayUrl(decision.url)
    ) {
      return;
    }
    event.preventDefault();
    options.onLog?.(`auto-login nav-blocked kind=external url=${safeOriginPath(rawUrl)}`);
    if (!win.isDestroyed() && win.isVisible()) {
      void shell.openExternal(decision.url).catch(() => undefined);
    }
  };
  win.webContents.on('will-navigate', (event, url) => {
    guardNavigation(event, url);
  });
  win.webContents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
    if (!isMainFrame) return;
    guardNavigation(event, url);
  });

  void win.loadURL(options.url).catch((error: unknown) => {
    console.warn('[MiguDesktop] Failed to load Auth Login Window:', error);
  });
  return win;
}
