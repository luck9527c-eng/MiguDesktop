import fs from 'node:fs';
import path from 'node:path';
import {
  BrowserWindow,
  Menu,
  nativeImage,
  screen,
  session,
  shell,
  type BrowserWindowConstructorOptions,
  type ContextMenuParams,
  type MenuItemConstructorOptions,
  type NativeImage,
  type WebContents,
} from 'electron';
import {
  APP_NAME,
  HOME_URL,
  MIN_WINDOW_SIZE,
  createIdlePlaybackState,
} from '../shared/defaults';
import { IPC } from '../shared/ipc';
import type {
  NavigationState,
  AudioQuality,
  PlaybackState,
  PlayerCommand,
  Settings,
  WindowBounds,
} from '../shared/types';
import { classifyUrl, isMiguAuthRelayUrl } from '../shared/url-policy';
import { getBoundsDisplays } from './display';
import {
  resolveWindowBounds,
  type Rect,
} from './window-bounds';

/**
 * Desktop UI polish CSS for Migu v5:
 * 1. Hide redundant top-right "客户端" header entry.
 * 2. Hide website bottom footer (咪咕生态 / 特色产品 / 客户端 / 版权备案).
 * 3. Hide bottom-right floating feedback icon.
 * 4. Hide visible scrollbars while preserving wheel/trackpad scrolling.
 * 5. Hide top promotional banner and let native content padding handle spacing.
 */
const HIDE_CLIENT_LINK_CSS = `
#pageHeader .download-login .right-login > .download-client { display: none !important; }
.footer-container { display: none !important; }
.migu-operation img[title="意见反馈"],
.migu-operation [title="意见反馈"],
.migu-operation img[src*="feedback"] { display: none !important; }
.migu-content_main > .top-banner-wrap, .top-banner-wrap { display: none !important; }
/* Sidebar playlist "more" menu is rendered with Element Plus teleported=false
   inside .migu-aside. Keep .aside-scroll-content as the vertical scroller but
   let the non-scrolling aside frame paint this popover above .migu-content_main
   and below official modals and the MiguDesktop audio-quality popover. */
.migu-aside { overflow: visible !important; z-index: 10 !important; }
.migu-aside .el-popper.operate-popover {
  z-index: 2000 !important;
  translate: 0 var(--migudesktop-sidebar-popover-shift-y, 0px);
}
#pageHeader { -webkit-app-region: drag !important; }
#pageHeader button,
#pageHeader a,
#pageHeader input,
#pageHeader .search-content,
#pageHeader .migu-login,
#pageHeader .migu-logo,
#pageHeader #migudesktop-nav-controls { -webkit-app-region: no-drag !important; }
#pageHeader .migu-login { margin-right: 108px !important; }
html, body, * { scrollbar-width: none !important; }
html::-webkit-scrollbar,
body::-webkit-scrollbar,
*::-webkit-scrollbar { width: 0 !important; height: 0 !important; display: none !important; }
`;

export interface MainWindowOptions {
  preloadPath: string;
  assetsDir: string;
  startHidden: boolean;
  getUserAgent: () => string;
  getSettings: () => Settings;
  saveBounds: (bounds: WindowBounds) => void;
  isQuitting: () => boolean;
  onQuitRequested: () => void;
  onToggleMiniPlayer: () => void;
  onOpenSettings: () => void;
  onCheckUpdates: () => void;
  onAttachAuthWebContents?: (webContents: WebContents) => void;
  onMainWindowShown?: () => void;
}

export class MainWindowController {
  private readonly win: BrowserWindow;
  private boundsTimer: ReturnType<typeof setTimeout> | null = null;
  private authWindow: BrowserWindow | null = null;
  private showOnReady: boolean;
  private hiddenForMini = false;
  private pendingMaximize: boolean;
  private hasBeenShown = false;
  private thumbarPlaying: boolean | null = null;
  private thumbarIcons: {
    prev: NativeImage;
    play: NativeImage;
    pause: NativeImage;
    next: NativeImage;
  } | null = null;
  private thumbarIconsLoaded = false;
  private lastPlayback: PlaybackState = createIdlePlaybackState();
  private clientLinkCssKey: string | null = null;
  private clientLinkCssPending = false;
  private lastSafeV5Url = new URL('/v5/', HOME_URL).href;
  private navigationState: NavigationState = {
    canGoBack: false,
    canGoForward: false,
  };

  constructor(private readonly options: MainWindowOptions) {
    const settings = options.getSettings();
    const resolved = resolveWindowBounds(settings.bounds, getBoundsDisplays());
    this.showOnReady = !options.startHidden;
    this.pendingMaximize = resolved.isMaximized;

    this.win = new BrowserWindow({
      width: resolved.width,
      height: resolved.height,
      x: resolved.x ?? undefined,
      y: resolved.y ?? undefined,
      minWidth: MIN_WINDOW_SIZE.width,
      minHeight: MIN_WINDOW_SIZE.height,
      show: false,
      title: APP_NAME,
      icon: this.resolveIcon(),
      backgroundColor: '#FFFFFF',
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color: '#FFFFFF00',
        symbolColor: '#4E5969',
        height: 36,
      },
      autoHideMenuBar: false,
      webPreferences: {
        preload: options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        spellcheck: false,
        // Keep playback/timer ticks flowing while the Main Window is hidden in
        // Mini Player or tray mode.
        backgroundThrottling: false,
      },
    });

    this.removeMenu();
    this.win.webContents.setUserAgent(options.getUserAgent());
    this.attachWebContents(this.win.webContents);
    this.attachWindowEvents();

    this.win.once('ready-to-show', () => {
      if (this.showOnReady && !this.hiddenForMini && !this.win.isDestroyed()) {
        this.showAndFocus();
      }
    });

    void this.win.loadURL(HOME_URL).catch((error: unknown) => {
      console.warn('[MiguDesktop] Failed to load Migu Music:', error);
    });
    this.updateThumbar(this.lastPlayback);
  }

  private resolveIcon(): string | undefined {
    const ico = path.join(this.options.assetsDir, 'icon.ico');
    const png = path.join(this.options.assetsDir, 'icon.png');
    if (fs.existsSync(ico)) return ico;
    if (fs.existsSync(png)) return png;
    return undefined;
  }

  private removeMenu(): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    win.setMenu(null);
    try {
      win.setMenuBarVisibility(false);
      win.removeMenu();
    } catch {
      // removeMenu is not available on every platform.
    }
  }

  private attachWebContents(webContents: WebContents): void {
    try {
      this.options.onAttachAuthWebContents?.(webContents);
    } catch (error) {
      console.warn('[MiguDesktop] Failed to attach auth frame observers:', error);
    }
    webContents.setWindowOpenHandler(({ url }) => this.handleWindowOpen(url));

    webContents.on('did-create-window', (child) => {
      this.attachAuthChildWindow(child);
    });

    webContents.on('will-navigate', (event, url) => {
      this.handleMainFrameNavigation(event, url);
    });

    webContents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
      if (!isMainFrame) return;
      this.handleMainFrameNavigation(event, url);
    });

    webContents.on('context-menu', (_event, params) => {
      this.showContextMenu(params);
    });

    webContents.on('dom-ready', () => {
      // A new top-level document drops previously inserted CSS.
      this.clientLinkCssKey = null;
      this.clientLinkCssPending = false;
      this.injectClientLinkHideCss();
    });

    webContents.on('did-finish-load', () => {
      if (this.win.isDestroyed()) return;
      this.rememberSafeV5Url(this.win.webContents.getURL());
      this.thumbarPlaying = null;
      this.updateThumbar(this.lastPlayback);
      this.injectClientLinkHideCss();
      this.publishNavigationState(true);
    });

    webContents.on('did-navigate', (_event, url) => {
      this.rememberSafeV5Url(url);
      this.injectClientLinkHideCss();
      this.publishNavigationState();
    });

    webContents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!isMainFrame) return;
      const decision = classifyUrl(url, HOME_URL);
      if (decision.kind !== 'migu-internal') {
        if (decision.kind === 'external') {
          void shell.openExternal(decision.url).catch(() => undefined);
        }
        this.restoreSafeV5Route();
        return;
      }
      this.lastSafeV5Url = decision.url;
      // SPA route changes keep the inserted CSS, but re-checking here also
      // covers cases where the header was mounted after initial load.
      this.injectClientLinkHideCss();
      this.publishNavigationState();
    });
  }

  private handleMainFrameNavigation(
    event: { preventDefault(): void },
    rawUrl: string,
  ): void {
    const decision = classifyUrl(rawUrl, HOME_URL);
    if (decision.kind === 'auth-popup') {
      // Auth/SSO pages must never replace the clean v5 SPA where the Player
      // Bridge is attached. Hand them to a controlled child window instead.
      event.preventDefault();
      this.openAuthWindow(decision.url);
      return;
    }
    if (decision.kind === 'unsafe') {
      event.preventDefault();
    } else if (decision.kind === 'external') {
      // Includes non-v5 Migu subdomains/pages and the download-client route;
      // never let them replace the v5 SPA in the Main Window.
      event.preventDefault();
      void shell.openExternal(decision.url).catch(() => undefined);
    }
  }

  private authWindowOptions(): BrowserWindowConstructorOptions {
    return {
      width: 520,
      height: 720,
      minWidth: 420,
      minHeight: 560,
      parent: this.win,
      modal: false,
      show: true,
      autoHideMenuBar: false,
      backgroundColor: '#FFFFFF',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    };
  }

  /**
   * Controlled auth/SSO child windows have no Migu preload attached. Only
   * official auth hosts and the official Migu callback page may render there;
   * third-party URLs are handed to the system browser and unsafe schemes are
   * blocked for both main-frame navigations and server redirects.
   */
  private attachAuthChildWindow(child: BrowserWindow): void {
    if (child.isDestroyed()) return;
    if (!this.authWindow || this.authWindow.isDestroyed()) {
      this.authWindow = child;
    }
    child.setMenu(null);
    try {
      child.setMenuBarVisibility(false);
      child.removeMenu();
    } catch {
      // Ignore platforms without a menu bar.
    }
    child.webContents.setUserAgent(this.options.getUserAgent());
    try {
      this.options.onAttachAuthWebContents?.(child.webContents);
    } catch (error) {
      console.warn('[MiguDesktop] Failed to attach auth frame observers:', error);
    }
    child.webContents.setWindowOpenHandler(({ url }) => {
      const decision = classifyUrl(url, HOME_URL);
      if (decision.kind === 'external') {
        void shell.openExternal(decision.url).catch(() => undefined);
      }
      return { action: 'deny' };
    });
    const guardChildNavigation = (
      event: { preventDefault(): void },
      rawUrl: string,
    ): void => {
      const decision = classifyUrl(rawUrl, HOME_URL);
      if (decision.kind === 'unsafe') {
        event.preventDefault();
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
      void shell.openExternal(decision.url).catch(() => undefined);
    };
    child.webContents.on('will-navigate', (event, url) => {
      guardChildNavigation(event, url);
    });
    child.webContents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
      if (!isMainFrame) return;
      guardChildNavigation(event, url);
    });
    child.on('closed', () => {
      if (this.authWindow === child) this.authWindow = null;
    });
  }

  private openAuthWindow(url: string): void {
    const decision = classifyUrl(url, HOME_URL);
    if (decision.kind !== 'auth-popup') return;
    if (this.authWindow && !this.authWindow.isDestroyed()) {
      this.authWindow.show();
      this.authWindow.focus();
      void this.authWindow.loadURL(decision.url).catch((error: unknown) => {
        console.warn('[MiguDesktop] Failed to load Auth Window:', error);
      });
      return;
    }
    const popup = new BrowserWindow({
      ...this.authWindowOptions(),
      title: '登录 — 咪咕音乐',
    });
    this.authWindow = popup;
    this.attachAuthChildWindow(popup);
    void popup.loadURL(decision.url).catch((error: unknown) => {
      console.warn('[MiguDesktop] Failed to load Auth Window:', error);
    });
  }

  private rememberSafeV5Url(rawUrl: string): void {
    const decision = classifyUrl(rawUrl, HOME_URL);
    if (decision.kind === 'migu-internal') {
      this.lastSafeV5Url = decision.url;
    }
  }

  private restoreSafeV5Route(): void {
    const win = this.win;
    if (win.isDestroyed()) return;
    const safeUrl = this.lastSafeV5Url;
    try {
      const current = new URL(win.webContents.getURL());
      const safe = new URL(safeUrl);
      if (
        current.origin === safe.origin &&
        current.pathname === safe.pathname &&
        current.search === safe.search
      ) {
        // Same-document restore keeps the v5 SPA alive while undoing the
        // blocked hash route (e.g. #/download/client).
        void win.webContents
          .executeJavaScript(
            `window.location.replace(${JSON.stringify(safeUrl)})`,
            true,
          )
          .catch(() => {
            if (win.isDestroyed()) return;
            void win.loadURL(safeUrl).catch((error: unknown) => {
              console.warn(
                '[MiguDesktop] Failed to restore safe v5 route:',
                error,
              );
            });
          });
        return;
      }
    } catch {
      // Fall through to a full load of the last safe v5 URL.
    }
    void win.loadURL(safeUrl).catch((error: unknown) => {
      console.warn('[MiguDesktop] Failed to restore safe v5 route:', error);
    });
  }

  private injectClientLinkHideCss(): void {
    const win = this.win;
    if (win.isDestroyed()) return;
    if (this.clientLinkCssKey !== null || this.clientLinkCssPending) return;
    this.clientLinkCssPending = true;
    void win.webContents
      .insertCSS(HIDE_CLIENT_LINK_CSS, { cssOrigin: 'user' })
      .then((key) => {
        this.clientLinkCssPending = false;
        if (!this.win.isDestroyed()) this.clientLinkCssKey = key;
      })
      .catch((error: unknown) => {
        this.clientLinkCssPending = false;
        console.warn('[MiguDesktop] Failed to hide client link:', error);
      });
  }

  private readNavigationState(): NavigationState {
    if (this.win.isDestroyed()) return { ...this.navigationState };
    try {
      const history = this.win.webContents.navigationHistory;
      return {
        canGoBack: history.canGoBack(),
        canGoForward: history.canGoForward(),
      };
    } catch {
      return { ...this.navigationState };
    }
  }

  getNavigationState(): NavigationState {
    const next = this.readNavigationState();
    this.navigationState = next;
    return { ...next };
  }

  private publishNavigationState(force = false): void {
    const next = this.readNavigationState();
    const changed =
      next.canGoBack !== this.navigationState.canGoBack ||
      next.canGoForward !== this.navigationState.canGoForward;
    this.navigationState = next;
    if (!changed && !force) return;
    if (this.win.isDestroyed()) return;
    try {
      this.win.webContents.send(IPC.EventNavStateChanged, { ...next });
    } catch (error) {
      console.warn('[MiguDesktop] Failed to publish navigation state:', error);
    }
  }

  goBack(): void {
    if (this.win.isDestroyed()) return;
    try {
      const history = this.win.webContents.navigationHistory;
      if (history.canGoBack()) history.goBack();
    } catch (error) {
      console.warn('[MiguDesktop] Failed to navigate back:', error);
    }
  }

  goForward(): void {
    if (this.win.isDestroyed()) return;
    try {
      const history = this.win.webContents.navigationHistory;
      if (history.canGoForward()) history.goForward();
    } catch (error) {
      console.warn('[MiguDesktop] Failed to navigate forward:', error);
    }
  }

  reload(): void {
    if (this.win.isDestroyed()) return;
    try {
      const currentUrl = this.win.webContents.getURL();
      const decision = classifyUrl(currentUrl, HOME_URL);
      if (decision.kind !== 'migu-internal') {
        void this.win.loadURL(HOME_URL).catch((error: unknown) => {
          console.warn('[MiguDesktop] Failed to load Migu Music on reload:', error);
        });
        return;
      }
      this.win.webContents.reload();
    } catch (error) {
      console.warn('[MiguDesktop] Failed to reload page:', error);
    }
  }

  private handleWindowOpen(
    rawUrl: string,
  ):
    | { action: 'deny' }
    | { action: 'allow'; overrideBrowserWindowOptions?: BrowserWindowConstructorOptions } {
    const decision = classifyUrl(rawUrl, HOME_URL);
    switch (decision.kind) {
      case 'auth-popup': {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: this.authWindowOptions(),
        };
      }
      case 'migu-internal': {
        // Only music.migu.cn v5 SPA routes (excluding #/download/client) stay
        // in the single clean Main Window where the Player Bridge is attached.
        setImmediate(() => {
          if (this.win.isDestroyed()) return;
          void this.win.loadURL(decision.url).catch((error: unknown) => {
            console.warn('[MiguDesktop] Failed to navigate Migu URL:', error);
          });
        });
        return { action: 'deny' };
      }
      case 'external': {
        void shell.openExternal(decision.url).catch(() => undefined);
        return { action: 'deny' };
      }
      default:
        return { action: 'deny' };
    }
  }

  private showContextMenu(params: ContextMenuParams): void {
    if (this.win.isDestroyed()) return;
    const nav = this.readNavigationState();
    const template: MenuItemConstructorOptions[] = [];

    if (params.selectionText.trim() || params.isEditable) {
      template.push(
        {
          label: '复制',
          role: 'copy',
          enabled: params.editFlags.canCopy || params.selectionText.length > 0,
        },
        {
          label: '粘贴',
          role: 'paste',
          enabled: params.isEditable && params.editFlags.canPaste,
        },
        { label: '全选', role: 'selectAll' },
        { type: 'separator' },
      );
    }

    template.push(
      {
        label: '后退',
        enabled: nav.canGoBack,
        click: () => this.goBack(),
      },
      {
        label: '前进',
        enabled: nav.canGoForward,
        click: () => this.goForward(),
      },
      { label: '刷新页面', click: () => this.reload() },
      { type: 'separator' },
      {
        label: '切换到迷你播放器',
        click: () => this.options.onToggleMiniPlayer(),
      },
      { label: '设置...', click: () => this.options.onOpenSettings() },
      { label: '检查新版本', click: () => this.options.onCheckUpdates() },
    );

    Menu.buildFromTemplate(template).popup({ window: this.win });
  }

  private attachWindowEvents(): void {
    const win = this.win;

    win.on('resize', () => this.scheduleBoundsSave());
    win.on('move', () => this.scheduleBoundsSave());
    win.on('maximize', () => this.scheduleBoundsSave());
    win.on('unmaximize', () => this.scheduleBoundsSave());

    win.on('close', (event) => {
      if (this.options.isQuitting()) return;
      const settings = this.options.getSettings();
      if (settings.closeAction === 'quit') {
        event.preventDefault();
        this.options.onQuitRequested();
        return;
      }
      event.preventDefault();
      this.flushBounds();
      this.hideToTray();
    });

    win.on('closed', () => {
      if (this.boundsTimer !== null) {
        clearTimeout(this.boundsTimer);
        this.boundsTimer = null;
      }
    });
  }

  private clearBoundsTimer(): void {
    if (this.boundsTimer !== null) {
      clearTimeout(this.boundsTimer);
      this.boundsTimer = null;
    }
  }

  private scheduleBoundsSave(): void {
    if (this.win.isDestroyed() || this.win.isMinimized()) return;
    this.clearBoundsTimer();
    this.boundsTimer = setTimeout(() => {
      this.boundsTimer = null;
      if (this.win.isDestroyed() || this.win.isMinimized() || !this.hasBeenShown) {
        return;
      }
      this.options.saveBounds(this.captureBounds());
    }, 400);
  }

  private flushBounds(): void {
    this.clearBoundsTimer();
    if (this.win.isDestroyed() || this.win.isMinimized() || !this.hasBeenShown) {
      return;
    }
    this.options.saveBounds(this.captureBounds());
  }

  private captureBounds(): WindowBounds {
    const win = this.win;
    if (win.isDestroyed()) {
      return { ...this.options.getSettings().bounds };
    }
    const isMaximized = win.isMaximized();
    const raw =
      isMaximized || win.isMinimized()
        ? win.getNormalBounds()
        : win.getBounds();
    return {
      x: raw.x,
      y: raw.y,
      width: raw.width,
      height: raw.height,
      isMaximized,
    };
  }

  /** Persist any debounced bounds change before quit / Windows logoff. */
  flushPendingBounds(): void {
    this.flushBounds();
  }

  showAndFocus(): void {
    this.hiddenForMini = false;
    this.showOnReady = true;
    if (this.win.isDestroyed()) return;
    if (this.pendingMaximize) {
      // Restore persisted maximized state on the first real presentation, even
      // when the app started hidden in the System Tray.
      this.pendingMaximize = false;
      this.win.maximize();
    } else if (this.win.isMinimized()) {
      this.win.restore();
    }
    this.win.show();
    this.win.focus();
    this.hasBeenShown = true;
    if (this.thumbarPlaying === null) {
      this.updateThumbar(this.lastPlayback);
    }
    try {
      this.options.onMainWindowShown?.();
    } catch (error) {
      console.warn('[MiguDesktop] onMainWindowShown callback failed:', error);
    }
  }

  isPresentedToUser(): boolean {
    return !this.win.isDestroyed() && (this.win.isVisible() || this.showOnReady);
  }

  hideToTray(): void {
    this.hiddenForMini = false;
    this.showOnReady = false;
    if (!this.win.isDestroyed()) this.win.hide();
  }

  hideForMini(): void {
    this.flushBounds();
    this.hiddenForMini = true;
    this.showOnReady = false;
    if (!this.win.isDestroyed()) this.win.hide();
  }

  isVisible(): boolean {
    return !this.win.isDestroyed() && this.win.isVisible();
  }

  isMinimized(): boolean {
    return !this.win.isDestroyed() && this.win.isMinimized();
  }

  getWebContents(): WebContents | null {
    if (this.win.isDestroyed()) return null;
    return this.win.webContents;
  }

  isSender(webContents: WebContents): boolean {
    return !this.win.isDestroyed() && this.win.webContents === webContents;
  }

  sendPlayerCommand(command: PlayerCommand): void {
    if (this.win.isDestroyed()) return;
    try {
      this.win.webContents.send(IPC.BridgeCommand, command);
    } catch (error) {
      console.warn('[MiguDesktop] Failed to send Player Bridge command:', error);
    }
  }

  sendLyricsVisibility(visible: boolean): void {
    if (this.win.isDestroyed()) return;
    try {
      this.win.webContents.send(IPC.EventLyricsVisibilityChanged, visible);
    } catch {
      // The page may be navigating; the preload re-fetches on mount.
    }
  }

  sendAudioQuality(quality: AudioQuality): void {
    if (this.win.isDestroyed()) return;
    try {
      this.win.webContents.send(IPC.EventAudioQualityChanged, quality);
    } catch {
      // The page may be navigating; the preload re-fetches on mount.
    }
  }

  getCurrentDisplayWorkArea(): Rect {
    const bounds = this.win.isDestroyed()
      ? undefined
      : this.win.isMinimized()
        ? this.win.getNormalBounds()
        : this.win.getBounds();
    const display =
      bounds && screen.getAllDisplays().length > 0
        ? screen.getDisplayMatching(bounds)
        : screen.getPrimaryDisplay();
    return {
      x: display.workArea.x,
      y: display.workArea.y,
      width: display.workArea.width,
      height: display.workArea.height,
    };
  }

  /**
   * Resize the Main Window after validation, keeping it centered on its current
   * display and clamped inside that display's work area.
   */
  applySize(width: number, height: number): WindowBounds {
    const win = this.win;
    if (win.isDestroyed()) return this.captureBounds();
    this.clearBoundsTimer();
    this.pendingMaximize = false;
    const current =
      win.isMinimized() || win.isMaximized()
        ? win.getNormalBounds()
        : win.getBounds();
    if (win.isMinimized()) win.restore();
    if (win.isMaximized()) win.unmaximize();

    const display = screen.getDisplayMatching(current);
    const area: Rect = {
      x: display.workArea.x,
      y: display.workArea.y,
      width: display.workArea.width,
      height: display.workArea.height,
    };
    const targetWidth = Math.min(
      Math.round(width),
      Math.max(MIN_WINDOW_SIZE.width, area.width),
    );
    const targetHeight = Math.min(
      Math.round(height),
      Math.max(MIN_WINDOW_SIZE.height, area.height),
    );
    const x = Math.min(
      Math.max(
        current.x + Math.round((current.width - targetWidth) / 2),
        area.x,
      ),
      Math.max(area.x, area.x + area.width - targetWidth),
    );
    const y = Math.min(
      Math.max(
        current.y + Math.round((current.height - targetHeight) / 2),
        area.y,
      ),
      Math.max(area.y, area.y + area.height - targetHeight),
    );
    win.setBounds({ x, y, width: targetWidth, height: targetHeight }, false);
    this.clearBoundsTimer();
    return this.captureBounds();
  }

  resetBoundsToDefault(): WindowBounds {
    const win = this.win;
    if (win.isDestroyed()) return this.captureBounds();
    this.clearBoundsTimer();
    this.pendingMaximize = false;
    if (win.isMinimized()) win.restore();
    if (win.isMaximized()) win.unmaximize();
    const resolved = resolveWindowBounds(
      {
        x: null,
        y: null,
        width: 1280,
        height: 800,
        isMaximized: false,
      },
      getBoundsDisplays(),
    );
    win.setBounds(
      {
        x: resolved.x ?? 0,
        y: resolved.y ?? 0,
        width: resolved.width,
        height: resolved.height,
      },
      false,
    );
    this.clearBoundsTimer();
    return this.captureBounds();
  }

  private getThumbarIcons(): {
    prev: NativeImage;
    play: NativeImage;
    pause: NativeImage;
    next: NativeImage;
  } | null {
    if (this.thumbarIconsLoaded) return this.thumbarIcons;
    this.thumbarIconsLoaded = true;
    const prev = nativeImage.createFromPath(
      path.join(this.options.assetsDir, 'thumbar-prev.png'),
    );
    const play = nativeImage.createFromPath(
      path.join(this.options.assetsDir, 'thumbar-play.png'),
    );
    const pause = nativeImage.createFromPath(
      path.join(this.options.assetsDir, 'thumbar-pause.png'),
    );
    const next = nativeImage.createFromPath(
      path.join(this.options.assetsDir, 'thumbar-next.png'),
    );
    if (prev.isEmpty() || play.isEmpty() || pause.isEmpty() || next.isEmpty()) {
      this.thumbarIcons = null;
      return null;
    }
    this.thumbarIcons = { prev, play, pause, next };
    return this.thumbarIcons;
  }

  /**
   * Refresh Windows Taskbar Controls. Only re-applied when playing state
   * changes, because setThumbarButtons rebuilds native buttons.
   */
  updateThumbar(state: PlaybackState): void {
    this.lastPlayback = state;
    if (process.platform !== 'win32') return;
    if (this.win.isDestroyed()) return;
    const playing = state.isPlaying;
    if (this.thumbarPlaying === playing) return;

    const icons = this.getThumbarIcons();
    if (!icons) return;

    try {
      const applied = this.win.setThumbarButtons([
        {
          tooltip: '上一首',
          icon: icons.prev,
          click: () => this.sendPlayerCommand({ action: 'previousTrack' }),
        },
        {
          tooltip: playing ? '暂停' : '播放',
          icon: playing ? icons.pause : icons.play,
          click: () => this.sendPlayerCommand({ action: 'playPause' }),
        },
        {
          tooltip: '下一首',
          icon: icons.next,
          click: () => this.sendPlayerCommand({ action: 'nextTrack' }),
        },
      ]);
      if (applied) this.thumbarPlaying = playing;
    } catch (error) {
      console.warn('[MiguDesktop] Failed to set taskbar controls:', error);
    }
  }

  async clearWebSession(): Promise<void> {
    const ses = session.defaultSession;
    await ses.clearCache();
    await ses.clearStorageData();
    if (!this.win.isDestroyed()) {
      try {
        await this.win.loadURL(HOME_URL);
      } catch (error) {
        console.warn('[MiguDesktop] Page reload after clearing data failed:', error);
      }
    }
  }
}
